/**
 * MagpiePromptPresets — the workspace's 「提示词」 panel and its editor.
 *
 * The workspace sidebar used to have a 「智能流」 tab that was nothing but
 * a placeholder. It is now the prompt library: the schemes the user
 * saved, each with a name and a cover, ready to be dropped into the
 * composer.
 *
 * The panel and the composer's 「我的提示词 → 我的收藏」 show the very
 * same things — they both read ``MagpiePromptStore`` and both repaint on
 * its change event, so a scheme saved here shows up down there at once,
 * and a favorite cancelled down there disappears from here at once.
 *
 * The editor is a WinBox window wearing the **API configuration's own
 * classes** (``.sd-dialog`` / ``.sd-section`` / ``.sd-input`` …), so it
 * looks like the settings dialog rather than like a dialog of its own.
 *
 * The panel wears the 「项目」 tab's own clothes, so the two tabs read as
 * one sidebar:
 *
 *   1. the toolbar — 「新建提示词」 + the search field, in the very same
 *      bar the 「项目」 tab uses;
 *   2. the filter  — one button that opens a dropdown menu of the kinds;
 *   3. the schemes — the cards themselves.
 */

(function (window) {
    'use strict';

    const el = (id) => document.getElementById(id);

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function store() {
        return window.MagpiePromptStore || null;
    }

    /* ── The two icons of a scheme card ───────────────────────────
       Both are drawn inline, in the same hand as the rest of the
       gallery: a stroke, no fill, and ``currentColor`` so the button
       owns the colour.

       The pencil is the very same path the project cards use for
       「重命名」, so the two tabs draw the same glyph. The copy glyph
       is one closed path — the two-sheet version leaves its lower
       right corner open, and at eleven pixels that gap reads as a
       broken box rather than as a sheet of paper.
       ─────────────────────────────────────────────────────────────── */
    const EDIT_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" ' +
        'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 ' +
        '3.536L6.5 21.036H3v-3.572L16.732 3.732z"/></svg>';

    const COPY_ICON =
        '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" ' +
        'stroke="currentColor" stroke-width="2.1" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 ' +
        '0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>';

    /* ── The pin glyphs ───────────────────────────────────────────
       The 「常用」 group is the pinned schemes. The two glyphs are the
       ones the 我的提示词 window already uses for 置顶 / 取消置顶, so
       the same action is learned once and reads the same in both
       places.
       ─────────────────────────────────────────────────────────────── */
    const PIN_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" ' +
        'stroke="currentColor" stroke-width="1.9" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';

    const PIN_OFF_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" ' +
        'stroke="currentColor" stroke-width="1.9" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 17v5"/><path d="M15 9.34V6h1a2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/></svg>';

    /* ── The archive and restore glyphs ─────────────────────────
       The very same two paths the project cards use for their
       「归档」/「恢复」buttons — the two columns read as one
       sidebar, and the icons are learned once.
       ─────────────────────────────────────────────────────────────── */
    const ARCHIVE_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" ' +
        'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4"/></svg>';

    const RESTORE_ICON =
        '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"/></svg>';

    /* ── The import and export glyphs ────────────────────────────
       The old pair was two arrows over an open tray, and at thirteen
       pixels they read as one smudge — the tray disappeared and only
       a vertical line was left.

       These are the conventional pair, but drawn with room to
       breathe: the arrow stands **clear of the tray** (a gap of
       about four units), so the two shapes never merge into a
       blob, and the stroke is heavier (2) than the other menu icons
       (1.9) because a straight line at this size goes faint.

       Import — the arrow points **down into** the tray.
       Export — the arrow rises **out of** the tray.
       Same box, same arrow, opposite direction: the direction is the
       whole meaning, so it is drawn in the clearest way there is.
       ─────────────────────────────────────────────────────────────── */
    const IMPORT_ICON =
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 2.5V9"/><path d="m8.5 5.5 3.5 3.5 3.5-3.5"/>' +
        '<path d="M4 13.5V17a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3.5"/></svg>';

    const EXPORT_ICON =
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 9V2.5"/><path d="m8.5 6 3.5-3.5 3.5 3.5"/>' +
        '<path d="M4 13.5V17a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3.5"/></svg>';

    /* ── The three picture slots ───────────────────────────────────
       A scheme carries three pictures: two references and the result.
       The order here is the order the card lays them out in — the
       result takes the big cell on the left, the references stack on
       the right.

       The key is also the name of the database column, so the slot and
       the field it writes can never drift apart.
       ─────────────────────────────────────────────────────────────── */
    const SLOTS = [
        { key: 'ref1', label: '参考图 1', hint: '放在右侧小图的上格' },
        { key: 'ref2', label: '参考图 2（可选）', hint: '放在右侧小图的下格' },
        { key: 'gen', label: '生成图', hint: '放在左侧的大图' },
    ];

    /* ── 指令的四模块池图 ─────────────────────────────────────────
       与批量画布参考图池的固定槽位完全一致（见 batch-canvas 的
       POOL_SLOT_CONFIG）：四视图单张绑定主图，其余三模块支持多张。
       slotType 必须与后端 POOL_SLOT_TYPES / 画布 SLOT_TYPES 对齐。 */
    const POOL_SLOTS = [
        { type: 'fourView', step: '1. 四视图', label: '四视图', hint: '必填 · 锁定造型细节', required: true, multi: false },
        { type: 'person', step: '2. 人物', label: '人物', hint: '可选 · 支持多张', required: false, multi: true },
        { type: 'mood', step: '3. 调性图', label: '调性图', hint: '可选 · 支持多张', required: false, multi: true },
        { type: 'sellingPoint', step: '4. 卖点图', label: '卖点图', hint: '必填 ≥1 张', required: true, multi: true },
    ];

    function emptyPool() {
        return { fourView: [], person: [], mood: [], sellingPoint: [] };
    }

    function poolThumbUrl(imageId) {
        const id = Number(imageId);
        return id > 0 ? '/api/thumb/' + id + '?w=400' : '';
    }

    function poolEntryUrl(entry) {
        if (!entry) return '';
        return String(entry.url || entry.src || poolThumbUrl(entry.imageId));
    }

    /** 一条记录的池图（已归一化 [{imageId, slotType}]）；旧指令用 ref1/ref2 映射兜底。 */
    function poolImagesFromItem(item) {
        if (!item) return [];
        if (Array.isArray(item.poolImages) && item.poolImages.length) {
            return item.poolImages.filter((e) => e && Number(e.imageId) > 0 &&
                POOL_SLOTS.some((s) => s.type === e.slotType));
        }
        if ((item.category || 'image') === 'instruction') {
            const out = [];
            if (Number(item.ref1ImageId) > 0) out.push({ imageId: Number(item.ref1ImageId), slotType: 'fourView' });
            if (Number(item.ref2ImageId) > 0) out.push({ imageId: Number(item.ref2ImageId), slotType: 'sellingPoint' });
            return out;
        }
        return [];
    }

    function editorPoolFromItem(item) {
        const pool = emptyPool();
        poolImagesFromItem(item).forEach((entry) => {
            const src = poolThumbUrl(entry.imageId);
            if (!src) return;
            pool[entry.slotType].push({
                src: src, imageId: Number(entry.imageId),
                dirty: false, gallery: false,
                uid: 'p' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
            });
        });
        return pool;
    }

    function poolFlatCells(pool) {
        const out = [];
        POOL_SLOTS.forEach((slot) => {
            ((pool && pool[slot.type]) || []).forEach((cell, index) => {
                out.push({ slotType: slot.type, index: index, cell: cell });
            });
        });
        return out;
    }

    /** Report a failure to the user. */
    function reportError(prefix, err) {
        const message = (err && err.message) ? err.message : String(err || '');
        if (window.MagpieApiConfig && typeof window.MagpieApiConfig.showToast === 'function') {
            window.MagpieApiConfig.showToast(prefix + (message ? '：' + message : ''), 'error');
            return;
        }
        if (typeof window.showToast === 'function') {
            window.showToast(prefix + (message ? '：' + message : ''));
        }
    }

    function reportOk(message) {
        if (window.MagpieApiConfig && typeof window.MagpieApiConfig.showToast === 'function') {
            window.MagpieApiConfig.showToast(message);
            return;
        }
        if (typeof window.showToast === 'function') window.showToast(message);
    }

    /* ═══════════════════════════════════════════════════════════════
       THE PANEL — the workspace sidebar's 「提示词」 tab
       ═══════════════════════════════════════════════════════════════ */

    /* The key the panel's view choice is stored under. */
    const VIEW_KEY = 'prompts.view';

    /**
     * Read the view the user left the panel on.
     *
     * The panel is rebuilt from scratch on every change, so the choice
     * has to live outside of it — otherwise the list would go back to
     * the double-column grid every time the user switched the tab.
     *
     * A stored value that this build no longer knows about falls back
     * to the grid.
     */
    function readView() {
        const ui = window.MagpieUiState;
        if (!ui || typeof ui.read !== 'function') return 'grid';
        const stored = ui.read(VIEW_KEY, 'grid');
        return stored === 'list' ? 'list' : 'grid';
    }

    /** Remember the view the user is on. */
    function saveView(view) {
        const ui = window.MagpieUiState;
        if (!ui || typeof ui.write !== 'function') return;
        ui.write(VIEW_KEY, view === 'list' ? 'list' : 'grid');
    }

    /* The library switcher — 「提示词 / 指令」 — sits on its own row
       below the toolbar. Two plain segments on a quiet track, the
       same capsule family as 进行中 / 已归档. */
    const LIB_KEY = 'prompts.library';

    /** Read which library the user left the panel on. */
    function readLibrary() {
        const ui = window.MagpieUiState;
        if (!ui || typeof ui.read !== 'function') return 'prompts';
        return ui.read(LIB_KEY, 'prompts') === 'instructions'
            ? 'instructions' : 'prompts';
    }

    /** Remember which library the user is on. */
    function saveLibrary(library) {
        const ui = window.MagpieUiState;
        if (!ui || typeof ui.write !== 'function') return;
        ui.write(LIB_KEY, library === 'instructions' ? 'instructions' : 'prompts');
    }

    /** Is the panel currently showing the instruction library? */
    function isInstructionLibrary() {
        return STATE.library === 'instructions';
    }

    /** The category stored on a new scheme in the current library. */
    function currentCategory() {
        return isInstructionLibrary() ? 'instruction' : 'image';
    }

    /** The nouns that follow the active library. */
    function libraryNouns() {
        return isInstructionLibrary()
            ? { single: '指令', section: '指令预设库', search: '搜索标题、指令内容...' }
            : { single: '提示词', section: '提示词预设库', search: '搜索标题、提示词文案...' };
    }

    /** The panel's own state. */
    const STATE = {
        // Which half of the 「提示词 / 指令」 switcher is active.
        // Restored in ``init()`` (ui-state.js loads after this file).
        library: 'prompts',
        // What the user is searching for.
        search: '',
        // The category the chips are on — 'all' shows every scheme.
        category: 'all',
        // How the schemes are laid out — 'grid' (cards) or 'list' (rows).
        // The user's choice is remembered across reloads; it is restored
        // in ``init()`` (ui-state.js loads after this file, so the
        // stored value cannot be read at module load time).
        view: 'grid',
        // Which schemes are on show — 'active' (进行中) or 'archived'
        // (已归档)。归档只是把方案从「进行中」收起来，内容本身不动。
        scope: 'active',
    };

    /**
     * The schemes the panel shows.
     *
     * The panel lists the **favorites** — the same group the composer's
     * 「我的收藏」 shows. A scheme is a favorite by definition: the user
     * saved it on purpose, so it belongs there.
     *
     * 「进行中」shows the ones that are not archived; 「已归档」shows the
     * archived ones. The history prompts the user starred live in the
     * 「进行中」 group too — they are the user's own picks.
     */
    function panelItems() {
        const s = store();
        if (!s) return [];
        const instruction = isInstructionLibrary();
        if (STATE.scope === 'archived' && typeof s.archivedWithMeta === 'function') {
            return s.archivedWithMeta().filter((item) =>
                (item.category === 'instruction') === instruction);
        }
        const items = typeof s.activeWithMeta === 'function'
            ? s.activeWithMeta()
            : (typeof s.favoritesWithMeta === 'function'
                ? s.favoritesWithMeta()
                : s.favorites());
        return items.filter((item) =>
            (item.category === 'instruction') === instruction);
    }

    /** How many schemes sit behind each half of the capsule. */
    function scopeCounts() {
        const s = store();
        const instruction = isInstructionLibrary();
        const active = s && typeof s.activeWithMeta === 'function'
            ? s.activeWithMeta() : (s && typeof s.favorites === 'function' ? s.favorites() : []);
        const archived = s && typeof s.archivedWithMeta === 'function'
            ? s.archivedWithMeta() : [];
        return {
            active: active.filter((item) => (item.category === 'instruction') === instruction).length,
            archived: archived.filter((item) => (item.category === 'instruction') === instruction).length,
        };
    }

    /**
     * The schemes the panel shows, filtered by the search box.
     *
     * The search looks at the scheme's name and at its wording — the
     * name is what people remember, but they also remember the first
     * words of the prompt itself.
     */
    function visibleItems() {
        const keyword = String(STATE.search || '').trim().toLowerCase();
        let items = panelItems();
        // The kind chips filter the list. 'all' keeps everything.
        if (STATE.category && STATE.category !== 'all') {
            items = items.filter((item) => (item.category || 'image') === STATE.category);
        }
        if (!keyword) return items;
        return items.filter((item) => {
            const title = String(item.title || '').toLowerCase();
            const content = String(item.content || '').toLowerCase();
            return title.indexOf(keyword) >= 0 || content.indexOf(keyword) >= 0;
        });
    }

    /**
     * The kinds the panel can filter by.
     *
     * Each kind carries how many schemes are behind it, so the user can
     * see at a glance whether a kind is worth opening. A kind with
     * nothing in it is not shown at all.
     *
     * 「全部」and 「图片」are deliberately absent. 「全部」is what the
     * panel already shows — a button that turns the filter off is a
     * button that mostly sits there doing nothing, and the panel's
     * own chip (clicking the kind that is already on) does the same
     * job. 「图片」is the default kind of a scheme, so listing it as
     * a filter would swallow the menu: every scheme the user made
     * would be behind that one chip, and the kinds worth reaching
     * for (视频 / 音频 / 文本) would be pushed out of sight.
     */
    function categoryKinds() {
        const items = panelItems();
        const counts = {};
        items.forEach((item) => {
            const key = item.category || 'image';
            counts[key] = (counts[key] || 0) + 1;
        });
        const labels = (store() && store().CATEGORY_LABELS) || {};
        return ['video', 'audio', 'text', 'agent']
            .filter((value) => counts[value])
            .map((value) => ({
                value: value,
                label: labels[value] || value,
                count: counts[value],
            }));
    }

    /** The title of a scheme — its name, or the first line of its wording. */
    function itemTitle(item) {
        const title = String(item.title || '').trim();
        if (title) return title;
        const content = String(item.content || '').trim();
        return content.split('\n')[0] || '未命名提示词';
    }

    /** One line of the wording, for the line under the title. */
    function itemSummary(item) {
        const content = String(item.content || '').trim();
        if (!content) return '';
        const firstLine = content.split('\n')[0].trim();
        if (item.title && firstLine === item.title) {
            return content.split('\n').slice(1).join(' ').trim();
        }
        return firstLine;
    }

    /**
     * The empty state — an icon, a headline and a hint.
     *
     * It reads as "nothing here yet" rather than as a broken panel, so
     * the column never looks like it failed to load.
     */
    function emptyState(searching) {
        const icon = searching
            ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" ' +
              'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
              '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>'
            : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" ' +
              'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
              '<path d="M12 3l1.9 4.6L18.5 9.5 13.9 11.4 12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/>' +
              '<path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/></svg>';
        const archived = STATE.scope === 'archived';
        const noun = libraryNouns().single;
        const title = searching
            ? '没有匹配的' + noun
            : (archived ? '还没有已归档的' + noun : '还没有收藏的' + noun);
        const hint = searching
            ? '换个关键词，或切回「进行中」试试。'
            : (archived
                ? '在「进行中」里点归档按钮，' + noun + '就会收进这里。'
                : '点上面的「新建' + noun + '」，保存第一条' + noun + '。');
        return '<div class="ws-empty">' +
            '<span class="ws-empty__icon">' + icon + '</span>' +
            '<span class="ws-empty__title">' + title + '</span>' +
            '<span class="ws-empty__hint">' + hint + '</span>' +
            '</div>';
    }

    /**
     * The schemes as markup, grouped by 「常用」 when the grouping is
     * worth it.
     *
     * 「常用」 is the pinned group: the schemes the user reaches for
     * most, nailed to the top of the list. The grouping only happens in
     * the 「进行中」 view with no search running:
     *
     *   * during a search the result is a hit list — splitting it into
     *     two groups would mostly draw empty headings;
     *   * in 「已归档」 the archive is a shelf, not a working set.
     *
     * With nothing pinned there is no 「常用」 group at all, so the
     * panel looks exactly as it did before the first pin.
     */
    function listHtml(items, searching) {
        if (!items.length) return '';
        const grouped = !searching && STATE.scope === 'active';
        const pinned = grouped ? items.filter((item) => item.pinned) : [];
        if (!pinned.length) return items.map(itemHtml).join('');
        const rest = items.filter((item) => !item.pinned);
        return groupHtml('常用', pinned) +
            (rest.length ? groupHtml('其他方案', rest) : '');
    }

    /** One scheme, in the view the user is on. */
    function itemHtml(item) {
        return STATE.view === 'list' ? rowHtml(item) : cardHtml(item);
    }

    /** A titled group of schemes. The title is a heading, not a card. */
    function groupHtml(title, items) {
        return '<div class="ws-pt-group">' +
            '<div class="ws-pt-group__title">' + esc(title) +
            '<span class="ws-pt-group__count">' + items.length + '</span>' +
            '</div>' +
            items.map(itemHtml).join('') +
            '</div>';
    }

    function renderPanel() {
        const host = el('wsPromptsPanel');
        if (!host) return;
        const items = visibleItems();
        const searching = !!String(STATE.search || '').trim();
        const nouns = libraryNouns();

        // The panel is rebuilt from scratch, so the search field's focus
        // has to be carried over — otherwise the user is typing into a
        // field that no longer exists.
        const active = document.activeElement;
        const hadSearchFocus = active && active.id === 'wsPromptSearch';
        const caret = hadSearchFocus ? active.selectionStart : null;

        const cards = listHtml(items, searching);

        let emptyHtml;
        if (searching) {
            emptyHtml = emptyState(true);
        } else {
            emptyHtml = emptyState(false);
        }

        host.innerHTML =
            // ── 工具栏：新建 + 搜索 + ⋯ ─────────────────────────────
            // 一行三个控件，高度一致（36px），左右边缘和下面的分组
            // 头、卡片网格严格对齐。低频动作（导入 / 导出 / 视图切换
            // / 类型筛选）全部收进「⋯」里，平时一个词都不露。
            '<div class="ws-pt-bar">' +
            '<button type="button" class="ws-btn-primary" data-ws-new-prompt>' +
            '<span class="ws-btn-primary-icon">' +
            '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v16m8-8H4"/></svg>' +
            '</span><span>新建' + nouns.single + '</span></button>' +
            '<div class="ws-search-wrap ws-pt-search">' +
            '<svg class="ws-search-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" ' +
            'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>' +
            '<input class="ws-search-input' + (STATE.search ? ' ws-search-input--clear' : '') + '" ' +
            'id="wsPromptSearch" type="text" ' +
            'placeholder="' + nouns.search + '" value="' + esc(STATE.search || '') + '" />' +
            (STATE.search
                ? '<button class="ws-pt-search__clear" data-ws-clear-search title="清空搜索" ' +
                  'aria-label="清空搜索">' +
                  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" ' +
                  'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
                  '<path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>'
                : '') +
            '</div>' +
            '<div class="ws-pt-more" id="wsPromptMore">' +
            '<button type="button" class="ws-pt-more__btn" data-ws-more-toggle ' +
            'aria-haspopup="true" aria-expanded="false" title="更多操作（导入 / 导出 / 视图切换 / 类型筛选）">' +
            '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" ' +
            'aria-hidden="true">' +
            '<circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/>' +
            '<circle cx="19" cy="12" r="1.9"/></svg>' +
            '</button>' +
            '<div class="ws-pt-more__menu" id="wsPromptMoreMenu" role="menu">' +
            '<button type="button" class="ws-pt-more__item' +
            (STATE.view === 'grid' ? ' active' : '') +
            '" data-ws-view="grid" role="menuitem">' +
            '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
            'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
            '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/>' +
            '<rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>' +
            '</svg><span>双列网格</span></button>' +
            '<button type="button" class="ws-pt-more__item' +
            (STATE.view === 'list' ? ' active' : '') +
            '" data-ws-view="list" role="menuitem">' +
            '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
            'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M4 6h16M4 12h16M4 18h16"/></svg><span>紧凑列表</span></button>' +
            '<div class="ws-pt-more__sep"></div>' +
            '<button type="button" class="ws-pt-more__item" data-ws-import-prompts role="menuitem">' +
            IMPORT_ICON + '<span>导入提示词预设</span></button>' +
            '<button type="button" class="ws-pt-more__item" data-ws-export-prompts role="menuitem">' +
            EXPORT_ICON + '<span>导出当前预设库</span></button>' +
            // 类型筛选 —— 只有真有那一类方案时才有东西可列。没有
            // 的话就不能留一条光秃秃的分隔线。
            kindMenuHtml() +
            '<input type="file" accept="application/json,.json" ' +
            'id="wsPromptImportFile" hidden />' +
            '</div>' +
            '</div>' +
            '</div>' +

            // ── 库切换：「提示词 / 指令」 ────────────────────────
            // 两个库共用同一套预设存储，只按 category 分开显示。
            '<div class="ws-pt-library">' +
            '<button type="button" class="ws-pt-library__btn' +
            (!isInstructionLibrary() ? ' active' : '') +
            '" data-ws-library="prompts">提示词</button>' +
            '<button type="button" class="ws-pt-library__btn' +
            (isInstructionLibrary() ? ' active' : '') +
            '" data-ws-library="instructions">指令</button>' +
            '</div>' +

            // ── 分组头：标题 + 进行中 / 已归档 胶囊 ───────────────────
            '<div class="ws-pt-section">' +
            '<span class="ws-pt-section__title">' + nouns.section + '</span>' +
            scopeSegmentHtml() +
            '</div>' +

            // ── 已归档辅助栏 ──────────────────────────────────────
            // 只有在「已归档」视图下出现 —— 和项目那一列的辅助栏
            // 一样，一句话说明这里是什么。
            (STATE.scope === 'archived'
                ? '<div class="ws-archived-toolbar ws-archived-toolbar--prompt">' +
                  '<span class="ws-archived-hint">已归档的提示词仍在库里，' +
                  '点「恢复」可以放回「进行中」</span>' +
                  '</div>'
                : '') +

            // ── 提示词本体 ──────────────────────────────────────────
            // 「新建提示词」在上面的工具栏里已经有了 —— 底部不再
            // 重复放一个新建卡片。
            '<div class="ws-prompts-list' +
            (STATE.view === 'list' ? ' ws-prompts-list--list' : '') +
            '" id="wsPromptsList">' +
            (cards || emptyHtml) +
            '</div>';

        bindPanel(host);

        if (hadSearchFocus) {
            const search = host.querySelector('#wsPromptSearch');
            if (search) {
                search.focus();
                if (caret != null) {
                    try { search.setSelectionRange(caret, caret); } catch (_e) { /* noop */ }
                }
            }
        }
    }

    /**
     * Fill the composer with a scheme's wording **and** its reference pictures.
     *
     * A card is a prompt *plus* the pictures it was written for. Filling in
     * only the words would leave the user with a prompt that talks about
     * 「图一」 and 「图二」 while the composer has no pictures at all — the
     * prompt would be nonsense.
     *
     * Only the **references** come along (参考图1、参考图2). The 生成图 is
     * the *result* of the prompt, not an input to it — attaching it would
     * feed the model the very picture it is supposed to produce.
     */
    function applyToComposer(item) {
        if (!item || !item.content) return;
        const bar = window.MagpieInputBar;

        // 参考图1、参考图2 —— 按卡片上的顺序。生成图不带。
        const refIds = [item.ref1ImageId, item.ref2ImageId]
            .filter((id) => id != null && id !== '');

        let filled = false;
        if (bar && typeof bar.setPrompt === 'function') {
            bar.setPrompt(item.content);
            filled = true;
        } else if (bar && typeof bar.insertText === 'function') {
            bar.insertText(item.content);
            filled = true;
        }

        if (!filled) {
            // The composer is not up yet — the text goes in when it is.
            if (typeof window.showToast === 'function') {
                window.showToast('输入栏尚未就绪');
            }
            return;
        }

        if (!refIds.length) return;

        if (bar && typeof bar.addRefsByIds === 'function') {
            const outcome = bar.addRefsByIds(refIds);
            if (outcome.added && typeof window.showToast === 'function') {
                window.showToast(
                    '已填入提示词和 ' + outcome.added + ' 张参考图');
            } else if (outcome.full && typeof window.showToast === 'function') {
                window.showToast('参考图数量超过模型上限，部分图片未填入', 'warn');
            }
        }
    }

    function bindPanel(host) {
        host.querySelectorAll('[data-ws-library]').forEach((button) => {
            button.addEventListener('click', () => {
                const library = button.dataset.wsLibrary === 'instructions'
                    ? 'instructions' : 'prompts';
                if (STATE.library === library) return;
                STATE.library = library;
                saveLibrary(library);
                STATE.scope = 'active';
                STATE.search = '';
                STATE.category = 'all';
                renderPanel();
            });
        });

        host.querySelectorAll('[data-ws-new-prompt]').forEach((newButton) => {
            newButton.addEventListener('click', () => openEditor(null));
        });

        // 导入 / 导出。
        const importButton = host.querySelector('[data-ws-import-prompts]');
        const importFile = host.querySelector('#wsPromptImportFile');
        if (importButton && importFile) {
            importButton.addEventListener('click', () => {
                closeMoreMenu();
                importFile.click();
            });
            importFile.addEventListener('change', () => {
                const file = importFile.files && importFile.files[0];
                // The file is consumed — the same file must be pickable
                // again, so the input is cleared after every import.
                importFile.value = '';
                if (file) importPrompts(file);
            });
        }
        const exportButton = host.querySelector('[data-ws-export-prompts]');
        if (exportButton) {
            exportButton.addEventListener('click', () => {
                closeMoreMenu();
                exportPrompts();
            });
        }

        // 宫格 / 列表 —— 切换提示词的排布方式。
        host.querySelectorAll('[data-ws-view]').forEach((button) => {
            button.addEventListener('click', () => {
                STATE.view = button.dataset.wsView;
                // 记住这个选择 —— 刷新之后还是紧凑列表。
                saveView(STATE.view);
                closeMoreMenu();
                renderPanel();
            });
        });

        // 「⋯」—— 低频动作的收纳盒。
        const more = host.querySelector('#wsPromptMore');
        if (more) bindMoreMenu(more);

        // 类型筛选 —— 在「⋯」菜单里选一种类型。
        host.querySelectorAll('[data-ws-chip]').forEach((button) => {
            button.addEventListener('click', () => {
                // 再点一次已经选中的类型，就是取消筛选 —— 菜单里没有
                // 「全部」按钮，取消的动作得有个去处。
                const kind = button.dataset.wsChip;
                STATE.category = (STATE.category === kind) ? 'all' : kind;
                closeMoreMenu();
                renderPanel();
            });
        });

        // 进行中 / 已归档 —— 分组头右边的胶囊。
        host.querySelectorAll('[data-ws-scope]').forEach((button) => {
            button.addEventListener('click', () => {
                STATE.scope = button.dataset.wsScope;
                renderPanel();
            });
        });

        // 清空搜索。
        const clearSearch = host.querySelector('[data-ws-clear-search]');
        if (clearSearch) {
            clearSearch.addEventListener('click', () => {
                STATE.search = '';
                renderPanel();
            });
        }

        // The search box. It repaints only the list, so the caret stays
        // where the user put it while they type.
        const search = host.querySelector('#wsPromptSearch');
        if (search) {
            search.addEventListener('input', () => {
                STATE.search = search.value;
                renderPromptList(host);
            });
            search.addEventListener('keydown', (event) => {
                if (event.key === 'Escape') {
                    event.stopPropagation();
                    STATE.search = '';
                    renderPanel();
                }
            });
        }

        bindPromptCards(host);
    }

    /**
     * Wire the 「⋯」 menu — the button opens it, a click outside closes
     * it.
     *
     * The menu is rebuilt with the panel, so it is opened and closed by
     * a class on its wrapper rather than by showing and hiding nodes.
     */
    function bindMoreMenu(more) {
        const toggle = more.querySelector('[data-ws-more-toggle]');
        if (!toggle) return;

        toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            const open = !more.classList.contains('open');
            more.classList.toggle('open', open);
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        });

        const menu = more.querySelector('#wsPromptMoreMenu');
        if (menu) {
            menu.addEventListener('click', (event) => event.stopPropagation());
        }

        if (!more.dataset.boundOutside) {
            more.dataset.boundOutside = '1';
            document.addEventListener('click', () => {
                more.classList.remove('open');
                toggle.setAttribute('aria-expanded', 'false');
            });
        }
    }

    /** Close the 「⋯」 menu wherever it is open. */
    function closeMoreMenu() {
        document.querySelectorAll('#wsPromptMore.open').forEach((more) => {
            more.classList.remove('open');
            const toggle = more.querySelector('[data-ws-more-toggle]');
            if (toggle) toggle.setAttribute('aria-expanded', 'false');
        });
    }

    /** Wire the scheme cards — click fills the composer, the pencil edits. */
    function bindPromptCards(host) {
        host.querySelectorAll('[data-ws-prompt]').forEach((card) => {
            const activate = () => {
                const s = store();
                if (!s) return;
                const id = card.dataset.wsPrompt;
                const item = s.all().find((r) => r.id === id);
                if (item) applyToComposer(item);
            };
            card.addEventListener('click', activate);
            card.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    activate();
                }
            });
            // The pencil opens the editor for this scheme.
            const edit = card.querySelector('[data-ws-edit-prompt]');
            if (edit) {
                edit.addEventListener('click', (event) => {
                    event.stopPropagation();
                    const s = store();
                    if (!s) return;
                    const item = s.all().find((r) => r.id === card.dataset.wsPrompt);
                    if (item) openEditor(item);
                });
            }
            // The copy shortcut puts the wording on the clipboard.
            const copy = card.querySelector('[data-ws-copy-prompt]');
            if (copy) {
                copy.addEventListener('click', (event) => {
                    event.stopPropagation();
                    const s = store();
                    if (!s) return;
                    const item = s.all().find((r) => r.id === card.dataset.wsPrompt);
                    if (!item || !item.content) return;
                    copyToClipboard(item.content, copy);
                });
            }
            // 归档 —— 把这条提示词从「进行中」收起来。
            const archive = card.querySelector('[data-ws-archive-prompt]');
            if (archive) {
                archive.addEventListener('click', (event) => {
                    event.stopPropagation();
                    archivePrompt(archive.dataset.wsArchivePrompt);
                });
            }
            // 恢复 —— 把这条提示词放回「进行中」。
            const restore = card.querySelector('[data-ws-restore-prompt]');
            if (restore) {
                restore.addEventListener('click', (event) => {
                    event.stopPropagation();
                    restorePrompt(restore.dataset.wsRestorePrompt);
                });
            }
            // 置顶 —— 钉到「常用」。
            const pin = card.querySelector('[data-ws-pin-prompt]');
            if (pin) {
                pin.addEventListener('click', (event) => {
                    event.stopPropagation();
                    togglePinPrompt(pin.dataset.wsPinPrompt);
                });
            }
        });
    }

    /**
     * 置顶 / 取消置顶一条提示词。
     *
     * 「常用」分组就是置顶的那些 —— 置顶之后列表会重排，所以这里
     * 直接重画面板，而不是只改这颗按钮。
     */
    async function togglePinPrompt(id) {
        const s = store();
        if (!s || !id || typeof s.togglePin !== 'function') return;
        try {
            await s.togglePin(id);
            renderPanel();
        } catch (err) {
            reportError('操作失败', err);
        }
    }

    /**
     * 归档一条提示词。
     *
     * 归档只是把它从「进行中」列表里收起来 —— 文案、封面、那几张
     * 原图都还在库里。和项目卡片一样，操作之后给一次反悔的机会：
     * 撤销按钮把它放回「进行中」。
     */
    async function archivePrompt(id) {
        const s = store();
        if (!s || !id) return;
        const target = s.all().find((r) => r.id === id);
        if (!target) return;
        const name = itemTitle({
            title: target.title,
            content: target.content,
        });
        try {
            await s.setArchived(id, true);
        } catch (err) {
            reportError('归档失败', err);
            return;
        }
        renderPanel();
        if (typeof window.showUndoToast !== 'function') {
            reportOk('已归档「' + name + '」');
            return;
        }
        window.showUndoToast('已归档「' + name + '」', async () => {
            try {
                await s.setArchived(id, false);
                renderPanel();
            } catch (err) {
                reportError('恢复失败', err);
            }
        });
    }

    /**
     * 恢复一条已归档的提示词。
     *
     * 它原样回到「进行中」—— 文案、封面、那几张原图都没有变过。
     */
    async function restorePrompt(id) {
        const s = store();
        if (!s || !id) return;
        try {
            await s.setArchived(id, false);
        } catch (err) {
            reportError('恢复失败', err);
            return;
        }
        renderPanel();
    }

    /**
     * Put a text on the clipboard and say so.
     *
     * The button turns green for a moment — the toast would be too much
     * noise for something this small.
     */
    function copyToClipboard(text, button) {
        const done = () => {
            if (!button) return;
            // The tick replaces the glyph, but the 「复制」 caption of the
            // labelled pill stays — otherwise the button shrinks for the
            // length of the tick and then grows back.
            const caption = button.querySelector('span');
            button.classList.add('copied');
            button.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" ' +
                'stroke="currentColor" stroke-width="2.4" stroke-linecap="round" ' +
                'stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>';
            if (caption) button.appendChild(caption);
            setTimeout(() => {
                button.classList.remove('copied');
                button.innerHTML = COPY_ICON;
                if (caption) button.appendChild(caption);
            }, 1600);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(() => {
                reportError('复制失败', null);
            });
            return;
        }
        // The clipboard API is not available (an insecure origin) — fall
        // back to the old trick with a hidden textarea.
        try {
            const area = document.createElement('textarea');
            area.value = text;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            document.execCommand('copy');
            document.body.removeChild(area);
            done();
        } catch (_err) {
            reportError('复制失败', null);
        }
    }

    /**
     * Repaint only the list of schemes.
     *
     * The search box keeps the caret — the whole panel is not rebuilt
     * while the user is typing in it.
     */
    function renderPromptList(host) {
        const target = host || el('wsPromptsPanel');
        if (!target) return;
        const list = target.querySelector('#wsPromptsList');
        if (!list) {
            renderPanel();
            return;
        }
        const items = visibleItems();
        const searching = !!String(STATE.search || '').trim();
        const body = listHtml(items, searching);
        list.innerHTML = body || (searching
            ? emptyState(true)
            : emptyState(false));
        bindPromptCards(list);
    }

    /**
     * The pictures of a scheme, and how they are laid out.
     *
     * The scheme keeps three pictures apart — the generated one and one
     * or two references. The card shows them the way the user arranged
     * them: the **generated** picture is the big one on the left, the
     * **references** are the small ones stacked on the right.
     *
     * @returns {{main: string, side: string[]}}
     */
    function promptImages(item) {
        item = item || {};
        // 指令卡：优先四视图作大图，其余池图作侧图（无生成图概念）。
        if ((item.category || '') === 'instruction') {
            const pool = poolImagesFromItem(item);
            if (pool.length) {
                const entryUrl = (e) => String((e && (e.url || e.src)) || poolThumbUrl(e.imageId));
                const byType = (t) => pool.filter((e) => e.slotType === t)
                    .map(entryUrl).filter(Boolean);
                const fv = byType('fourView');
                const rest = pool.map(entryUrl).filter(Boolean);
                const main = fv.length ? fv[0] : (rest[0] || '');
                const side = rest.filter((u) => u !== main);
                if (main) return { main: main, side: side };
            }
        }
        const gen = String(item.gen || '');
        const ref1 = String(item.ref1 || '');
        const ref2 = String(item.ref2 || '');
        const cover = String(item.cover || '');
        const refs = [ref1, ref2].filter(Boolean);

        let main = '';
        let side = [];
        if (gen) {
            // The new shape — the result on the left, its references on
            // the right.
            main = gen;
            side = refs;
        } else if (refs.length) {
            // No generated picture yet — the references take the big
            // cell, the rest stack beside it.
            main = refs[0];
            side = refs.slice(1);
        } else if (cover) {
            // A scheme saved before the pictures were kept apart: the
            // stitched cover is all there is.
            main = cover;
        }
        return { main: main, side: side };
    }

    /**
     * The variable chips under a scheme.
     *
     * The wording of a scheme refers to its pictures as 「图1」 and
     * 「图2」 — the chips say which picture is which, so the user does
     * not have to count the thumbnails.
     */
    function promptVariables(item, images) {
        const chips = [];
        images.side.forEach((_url, index) => {
            chips.push({
                key: '图' + (index + 1),
                label: index === 0 ? '参考底图' : '参考图',
            });
        });
        if (!chips.length && images.main) {
            chips.push({ key: '图1', label: '底图' });
        }
        return chips;
    }

    /**
     * The Bento cover of a scheme.
     *
     * The project's own cover, rule for rule: the big picture on the
     * left, the small ones stacked on the right, the same 2fr / 1fr
     * split.
     *
     * The pictures are shown **as they are** — one picture is one tile.
     * The old version repeated a picture to fill the empty cells, so a
     * scheme with one picture showed the same one three times.
     *
     * There is no count badge in the corner. The project cards carry
     * one because a project *is* a pile of pictures — the number is
     * the point. A scheme is a few lines of wording with a couple of
     * references attached, so the number told the user nothing they
     * could not see by looking.
     */
    function thumbnailHtml(item, images) {
        if (!images.main) {
            return '<div class="ws-bento-cover ws-bento-cover--prompt">' +
                '<div class="ws-bento-empty" style="grid-column:1 / -1;">无图</div>' +
                '</div>';
        }

        const main = images.main;
        const side = images.side.slice(0, 2);

        // One picture — it fills the whole tile.
        if (!side.length) {
            return '<div class="ws-bento-cover ws-bento-cover--prompt ws-bento-cover--single">' +
                '<img class="bento-large" src="' + esc(main) + '" alt="" loading="lazy" decoding="async" />' +
                '<div class="ws-bento-vignette"></div>' +
                '</div>';
        }

        // Two or three — the big one on the left, the rest stacked on
        // the right.
        const stackClass = 'bento-stack' + (side.length < 2 ? ' bento-stack--one' : '');
        return '<div class="ws-bento-cover ws-bento-cover--prompt">' +
            '<img class="bento-large" src="' + esc(main) + '" alt="" loading="lazy" decoding="async" />' +
            '<div class="' + stackClass + '">' +
            side.map((url) =>
                '<img src="' + esc(url) + '" alt="" loading="lazy" decoding="async" />').join('') +
            '</div>' +
            '<div class="ws-bento-vignette"></div>' +
            '</div>';
    }

    /**
     * The 「进行中 / 已归档」 capsule of the group header.
     *
     * It says how many schemes sit behind each half, so the user can
     * see at a glance whether the other half is worth opening — the
     * very same capsule the project column uses.
     */
    function scopeSegmentHtml() {
        const counts = scopeCounts();
        return '<div class="ws-pt-segment" role="tablist">' +
            '<button type="button" class="ws-pt-segment__btn' +
            (STATE.scope === 'active' ? ' active' : '') +
            '" data-ws-scope="active" role="tab">进行中 <span>' + counts.active + '</span></button>' +
            '<button type="button" class="ws-pt-segment__btn' +
            (STATE.scope === 'archived' ? ' active' : '') +
            '" data-ws-scope="archived" role="tab">已归档 <span>' + counts.archived + '</span></button>' +
            '</div>';
    }

    /**
     * The kinds, as rows of the 「⋯」 menu.
     *
     * The one in force is filled, so it is never in doubt.
     */
    function kindMenuHtml() {
        const kinds = categoryKinds();
        if (!kinds.length) return '';
        // 类型筛选自己带一条分隔线 —— 它是菜单里的第三组，前两组
        // （视图切换、导入导出）已经各自分过了。
        return '<div class="ws-pt-more__sep"></div>' + kinds.map((kind) => {
            const active = STATE.category === kind.value;
            return '<button type="button" class="ws-pt-more__item' +
                (active ? ' active' : '') +
                '" data-ws-chip="' + esc(kind.value) + '" role="menuitem">' +
                '<span class="ws-pt-more__label">' + esc(kind.label) + '</span>' +
                '<span class="ws-pt-more__count">' + kind.count + '</span>' +
                '</button>';
        }).join('');
    }

    /** The markup of one scheme card. */
    function cardHtml(item) {
        const title = itemTitle(item);
        const summary = itemSummary(item);
        const images = promptImages(item);
        const variables = promptVariables(item, images);
        return '<div class="ws-prompt-card" data-ws-prompt="' + esc(item.id) + '" ' +
            'role="button" tabindex="0" title="' + esc(summary || title) + '">' +
            thumbnailHtml(item, images) +
            '<div class="ws-prompt-card__body">' +
            // 标题一行：左边是名字，右边是操作按钮。
            //
            // 这里原来有一颗「选用 / 当前」胶囊 —— 那是「设为当前主用
            // 提示词」，唯一的用处是把一条提示词永久顶到列表最前面。
            // 但这些方案大多是用一次就完的，为它单独占一个常驻按钮
            // 不值当：既占地方，又把真正要用的动作挤到悬停才出现。
            // 置顶改成了图钉按钮，和另外三个动作一起放在悬停栏里。
            '<div class="ws-prompt-card__titlerow">' +
            '<span class="ws-prompt-card__title">' + esc(title) + '</span>' +
            // 四个动作并排站在标题行右端，只用图标。默认看不见 ——
            // 鼠标移到卡片上，它们才出现。
            '<span class="ws-prompt-card__actions">' +
            pinButton(item) +
            scopeActionButton(item) +
            copyButton(item) +
            '<span class="ws-prompt-card__action" data-ws-edit-prompt="' + esc(item.id) + '" ' +
            'role="button" title="编辑提示词" aria-label="编辑提示词">' +
            EDIT_ICON +
            '</span>' +
            '</span>' +
            '</div>' +
            (summary
                ? '<p class="ws-prompt-card__text">' + esc(summary) + '</p>'
                : '') +
            '</div>' +
            // 底部只留变量标记。没有变量就整块不画，免得留一条什么
            // 都没有的分隔线。
            (variables.length
                ? '<div class="ws-prompt-card__foot">' +
                  '<span class="ws-prompt-card__vars">' +
                  variables.map((v) => '{' + esc(v.key) + ':' + esc(v.label) + '}').join(' ') +
                  '</span>' +
                  '</div>'
                : '') +
            '</div>';
    }

    /**
     * The copy shortcut of one scheme.
     *
     * It is always the quiet square — icon only. The labelled pill
     * that used to sit in the card's bottom bar is gone: the copy
     * now lives in the card's action bar, next to the archive and
     * the pencil, and a row of words would crowd the title.
     */
    function copyButton(item) {
        return '<button type="button" class="ws-pt-copy" ' +
            'data-ws-copy-prompt="' + esc(item.id) + '" ' +
            'title="复制提示词" aria-label="复制提示词">' +
            COPY_ICON +
            '</button>';
    }

    /**
     * The pin of one scheme — 置顶到「常用」。
     *
     * 「常用」不是另一个字段，就是置顶：钉住的方案排在收藏列表最
     * 前面，面板把它们单独拎成一组，最常用的几条一眼就能拿到。
     *
     * A pinned scheme shows the solid pin and a filled state, so the
     * button itself says whether it is already in 「常用」.
     */
    function pinButton(item) {
        const pinned = !!item.pinned;
        return '<button type="button" class="ws-pt-pin' +
            (pinned ? ' is-on' : '') + '" ' +
            'data-ws-pin-prompt="' + esc(item.id) + '" ' +
            'title="' + (pinned ? '取消置顶' : '置顶到「常用」') + '" ' +
            'aria-label="' + (pinned ? '取消置顶' : '置顶到「常用」') + '">' +
            (pinned ? PIN_ICON : PIN_OFF_ICON) +
            '</button>';
    }

    /**
     * The markup of one scheme, as a row.
     *
     * The row is the list view of the same thing the card is in the grid
     * view: a small cover, the name, the wording and the kind's badge.
     * With more room, the wording gets a full line instead of two
     * clipped ones.
     */
    function rowHtml(item) {
        const title = itemTitle(item);
        const summary = itemSummary(item);
        const images = promptImages(item);
        return '<div class="ws-prompt-row" data-ws-prompt="' + esc(item.id) + '" ' +
            'role="button" tabindex="0" title="' + esc(summary || title) + '">' +
            '<span class="ws-prompt-row__cover">' +
            (images.main
                ? '<img src="' + esc(images.main) + '" alt="" loading="lazy" />'
                : '<span class="ws-prompt-card__initial">' +
                  esc(title.charAt(0) || '?') + '</span>') +
            '</span>' +
            '<span class="ws-prompt-row__body">' +
            '<span class="ws-prompt-row__titlerow">' +
            '<span class="ws-prompt-row__title">' + esc(title) + '</span>' +
            '</span>' +
            (summary
                ? '<span class="ws-prompt-row__text">' + esc(summary) + '</span>'
                : '') +
            '</span>' +
            // 三个操作按钮 —— 悬停才出现，和项目卡片的那一套动作一个
            // 脾气。
            //
            // 这一行原来最右边挂着一颗类型标签（「图片」），悬停时它
            // 会收起给按钮腾地方。但提示词方案本身没有「存图片的
            // 项目」那种属性 —— 类型是方案自己的分类，从「⋯」菜单
            // 的筛选里就能看出来，一行字挂在那儿只是噪音。
            pinButton(item) +
            copyButton(item) +
            scopeActionButton(item) +
            '<span class="ws-prompt-card__action" data-ws-edit-prompt="' + esc(item.id) + '" ' +
            'role="button" title="编辑提示词" aria-label="编辑提示词">' +
            EDIT_ICON +
            '</span>' +
            '</div>';
    }

    /**
     * The archive / restore button of one scheme.
     *
     * It follows the panel's scope: in 「进行中」 it archives the
     * scheme, in 「已归档」 it restores it — the same two actions the
     * project cards offer.
     *
     * Icon only, always. The labelled pill it used to be is gone —
     * the button now lives in the card's action bar, where the
     * archive, the copy and the pencil stand side by side.
     */
    function scopeActionButton(item) {
        const archived = STATE.scope === 'archived';
        if (archived) {
            return '<button type="button" class="ws-restore-btn" ' +
                'data-ws-restore-prompt="' + esc(item.id) + '" ' +
                'title="恢复提示词" aria-label="恢复提示词">' +
                RESTORE_ICON +
                '</button>';
        }
        return '<button type="button" class="ws-pt-archive" ' +
            'data-ws-archive-prompt="' + esc(item.id) + '" ' +
            'title="归档提示词" aria-label="归档提示词">' +
            ARCHIVE_ICON +
            '</button>';
    }


    /* ═══════════════════════════════════════════════════════════════
       THE EDITOR — a WinBox window in the settings' clothes
       ═══════════════════════════════════════════════════════════════ */

    const EDITOR = {
        winbox: null,
        // The scheme being edited. ``null`` means a new one.
        id: null,
        // 'image' (or another prompt category) vs 'instruction'.
        // Instructions are plain text fragments — no picture slots.
        category: 'image',
        title: '',
        content: '',
        // The three pictures. A picture the user just picked is a data
        // URL; a picture that was already saved is the library's own
        // thumbnail address. Either way the slot shows it.
        ref1: '',
        ref2: '',
        gen: '',
        // The stitched cover of an older scheme — it is shown until the
        // user puts their own pictures in the slots.
        legacyCover: '',
        // Which slots the user replaced in this session. Only those are
        // uploaded again on save — the ones they did not touch keep the
        // picture they already had.
        changed: {},
        // The library picture the cover was uploaded to.
        coverImageId: null,
        // The library pictures of the three originals — the card lays
        // them out one big + one or two small, so they are kept apart
        // instead of only existing as the stitched cover.
        ref1ImageId: null,
        ref2ImageId: null,
        genImageId: null,
        // 指令模式的四模块池图：{fourView:[cell], person:[], mood:[], sellingPoint:[]}
        // cell = {src, imageId, dirty(新上传的本地图), gallery(图库直选只引用), uid}
        pool: { fourView: [], person: [], mood: [], sellingPoint: [] },
        saving: false,
    };

    /**
     * The window's own options.
     *
     * The classes are the settings window's — they carry the rounded
     * frame, the white header and the visible control chips (the close
     * button is white-on-white without them, because WinBox paints its
     * glyphs for a coloured title bar).
     *
     * ``header: 48`` sets the header's height, and WinBox moves the body
     * down by the same amount — the body has to start below the header
     * or the content hides under it.
     */
    function editorOptions() {
        const compact = window.innerWidth < 1100;
        return {
            id: 'magpie-prompt-editor-window',
            title: EDITOR.id ? '编辑提示词'
                : (EDITOR.category === 'instruction' ? '新建指令' : '新建提示词'),
            width: compact ? '96%' : 880,
            height: compact ? '90%' : 660,
            minwidth: compact ? 320 : 720,
            minheight: compact ? 480 : 560,
            x: 'center',
            y: 'center',
            autosize: false,
            overflow: true,
            modal: false,
            background: '#ffffff',
            header: 48,
            // The same chrome as the settings window.
            class: [
                'winbox-react',
                'winbox-ai-generation',
                'winbox-tool-window',
                'winbox-settings-window',
                'no-min',
                'no-full',
            ],
        };
    }

    /**
     * The body of the editor.
     *
     * The classes are the settings dialog's own — the window is the
     * same product, so it should look like it. The nav rail is left out
     * (there is nothing to navigate), so the detail panel takes the
     * whole width.
     */
    function editorMarkup() {
        return '<div class="sd-window-template sd-root">' +
            '<div class="sd-dialog">' +
            // The nav rail is left out — there is nothing to navigate — so
            // the detail panel takes the whole width.
            '<div class="sd-layout sd-layout--single">' +
            '<div class="sd-main">' +
            '<div class="sd-workspace sd-workspace--single">' +
            '<div class="sd-content-panel sd-content-panel--providers">' +

            // ── 头部：标题与操作 ──────────────────────────────
            '<div class="sd-section sd-section--compact">' +
            '<div class="sd-panel-header">' +
            '<div class="sd-profile-hero">' +
            '<span class="sd-provider-avatar sd-provider-avatar--large sd-provider-avatar--amber">' +
            esc((EDITOR.title || '?').charAt(0) || '?') + '</span>' +
            '<div>' +
            '<h3 class="sd-section-title">' +
            esc(EDITOR.id ? (EDITOR.title || '编辑提示词')
                : (EDITOR.category === 'instruction' ? '新建指令方案' : '新建提示词方案')) + '</h3>' +
            '<div class="sd-inline-meta"><span>我的收藏预设</span>' +
            '<span>与工作区「提示词」和底部输入栏实时同步</span></div>' +
            '</div></div>' +
            '<div class="sd-inline-row">' +
            '<button class="sd-button" data-pe-save>保存提示词</button>' +
            (EDITOR.id
                ? '<button class="sd-danger-button" data-pe-delete>删除预设</button>'
                : '') +
            '</div>' +
            '</div></div>' +

            // ── 标题 ──────────────────────────────────────────
            '<div class="sd-section">' +
            '<label class="sd-field sd-field--column sd-field--full">' +
            '<span class="sd-label sd-label--stacked">提示词标题</span>' +
            '<input class="sd-input" id="peTitle" type="text" value="' + esc(EDITOR.title) + '" ' +
            'placeholder="请输入提示词标题..." />' +
            '</label></div>' +

            // ── 文案 ──────────────────────────────────────────
            '<div class="sd-section">' +
            '<label class="sd-field sd-field--column sd-field--full">' +
            '<span class="sd-label sd-label--stacked">提示词文案</span>' +
            '<textarea class="sd-textarea pe-textarea" id="peContent" rows="6" ' +
            'placeholder="请输入完整提示词文案...">' + esc(EDITOR.content) + '</textarea>' +
            '</label></div>' +

            // ── 图片上传 + 缩略图预览 ───────────────────────────
            uploadSectionHtml() +

            '</div></div></div></div></div>';
    }

    /**
     * The card's own layout, drawn with the pictures at hand.
     *
     * It is the very same markup the card uses — so what the editor
     * shows is what the card will show, and there is no stitched
     * cover in between to go out of date.
     */
    function isInstructionEditor() {
        return EDITOR.category === 'instruction';
    }

    function poolCellSlot(cell, slot, target) {
        const src = cell ? cell.src : '';
        const label = slot.label + (target === 'new' ? '' : ' ' + (Number(target) + 1));
        const classes = 'sd-upload-slot' + (src ? ' sd-upload-slot--filled' : '');
        return '<div class="sd-upload-wrap sd-pool-cell">' +
            '<label class="' + classes + '">' +
            (src
                ? '<img src="' + esc(src) + '" alt="' + esc(label) + '" />'
                : '<span class="sd-upload-slot__label">' + esc(label) + '<br><small>点击上传</small></span>') +
            '<input type="file" accept="image/*" data-pe-pool-upload="' + slot.type + '" data-pe-pool-index="' + esc(String(target)) + '" />' +
            '</label>' +
            (src
                ? '<button type="button" class="sd-upload-remove" data-pe-pool-remove="' + slot.type + ':' + esc(String(target)) + '" ' +
                    'title="移除这张图" aria-label="移除这张图">' +
                    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" ' +
                    'stroke="currentColor" stroke-width="2.4" stroke-linecap="round" ' +
                    'aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
                    '</button>'
                : '') +
            '<button type="button" class="sd-upload-from-gallery" data-pe-pool-gallery="' + slot.type + ':' + esc(String(target)) + '" ' +
                'title="从图库里挑一张图放到这个槽位">' +
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
                'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/>' +
                '<path d="m4.5 18.5 5-5 4 4 3-3 3 3"/></svg>从图库选取</button>' +
            '</div>';
    }

    function poolRowHtml(slot) {
        const cells = (EDITOR.pool && EDITOR.pool[slot.type]) || [];
        let cellsHtml = cells.map((cell, i) => poolCellSlot(cell, slot, i)).join('');
        if (slot.multi || !cells.length) {
            cellsHtml += poolCellSlot(null, slot, 'new');
        }
        return '<div class="sd-pool-row" data-pe-pool-row="' + slot.type + '">' +
            '<div class="sd-pool-row__head">' +
            '<span class="sd-pool-row__step">' + esc(slot.step) + '</span>' +
            '<span class="sd-pool-row__req' + (slot.required ? ' is-required' : '') + '">' +
            (slot.required ? '必填' : '可选') + '</span>' +
            '<span class="sd-pool-row__hint">' + esc(slot.hint) + '</span>' +
            '<span class="sd-pool-row__count">' + cells.length + '</span>' +
            '</div>' +
            '<div class="sd-pool-row__cells">' + cellsHtml +
            (slot.multi
                ? '<button type="button" class="sd-pool-add" data-pe-pool-add="' + slot.type + '" ' +
                    'title="添加一格' + esc(slot.label) + '"><span>+</span>添加</button>'
                : '') +
            '</div></div>';
    }

    function poolSectionInnerHtml() {
        return '<div class="sd-pool-editor" data-pe-pool>' +
            POOL_SLOTS.map(poolRowHtml).join('') +
            '</div>';
    }

    function uploadSectionHtml() {
        if (isInstructionEditor()) {
            return '<div class="sd-section">' +
                '<div class="sd-grid sd-grid--stacked">' +
                '<div class="sd-field sd-field--column">' +
                '<span class="sd-label sd-label--stacked">上传四模块参考图（与批量画布参考图池一致）</span>' +
                poolSectionInnerHtml() +
                '<span class="sd-field-hint">在批量画布「文本生成」选中这条指令时，文案会填入需求输入栏，四张图会按模块填入参考图池；之后在池子里逐格替换即可。</span>' +
                '</div>' +
                '<div class="sd-field sd-field--column">' +
                '<span class="sd-label sd-label--stacked">卡片缩略图预览</span>' +
                previewBentoHtml() +
                '</div>' +
                '</div></div>';
        }
        return '<div class="sd-section">' +
            '<div class="sd-grid sd-grid--stacked">' +
            '<div class="sd-field sd-field--column">' +
            '<span class="sd-label sd-label--stacked">上传参考图（1~2 张）与生成图（1 张）</span>' +
            '<div class="sd-upload-grid">' +
            SLOTS.map((slot) =>
                uploadSlot(slot.key, slot.label, EDITOR[slot.key], slot.key === 'gen')).join('') +
            '</div>' +
            '<span class="sd-field-hint">点击槽位上传本地图片，或点槽位下方「从图库选取」直接用图库现成的图。左边的大图放生成图，右边的小图放参考图 —— 卡片就按这个排版显示。</span>' +
            '</div>' +
            '<div class="sd-field sd-field--column">' +
            '<span class="sd-label sd-label--stacked">卡片缩略图预览</span>' +
            previewBentoHtml() +
            '</div>' +
            '</div></div>';
    }

    function editorPoolPreviewItem() {
        const poolImages = poolFlatCells(EDITOR.pool || emptyPool()).map((f) => ({
            imageId: f.cell.imageId || 0,
            slotType: f.slotType,
            url: f.cell.src,
        }));
        return {
            category: 'instruction',
            gen: '', ref1: '', ref2: '', cover: EDITOR.legacyCover,
            poolImages: poolImages,
        };
    }

    function previewBentoHtml() {
        const images = isInstructionEditor()
            ? promptImages(editorPoolPreviewItem())
            : promptImages({
                gen: EDITOR.gen,
                ref1: EDITOR.ref1,
                ref2: EDITOR.ref2,
                cover: EDITOR.legacyCover,
            });
        if (!images.main) {
            return '<div class="sd-cover-preview sd-cover-preview--empty">' +
                '<span class="sd-cover-preview__hint">上传图片后这里会实时显示卡片缩略图</span>' +
                '</div>';
        }
        return '<div class="sd-cover-preview sd-cover-preview--bento">' +
            thumbnailHtml(null, images) +
            '</div>';
    }

    /**
     * One upload slot — a dashed box with the picture in it.
     *
     * A filled slot grows a small 「×」 in its corner, so a picture
     * can be taken away again.
     */
    function uploadSlot(slot, label, src, isGenerated) {
        const classes = 'sd-upload-slot' + (isGenerated ? ' sd-upload-slot--gen' : '') +
            (src ? ' sd-upload-slot--filled' : '');
        return '<div class="sd-upload-wrap">' +
            '<label class="' + classes + '">' +
            (src
                ? '<img src="' + esc(src) + '" alt="' + esc(label) + '" />'
                : '<span class="sd-upload-slot__label">' + esc(label) + '</span>') +
            '<input type="file" accept="image/*" data-pe-upload="' + slot + '" />' +
            '</label>' +
            (src
                ? '<button type="button" class="sd-upload-remove" data-pe-remove="' + slot + '" ' +
                    'title="移除这张图" aria-label="移除这张图">' +
                    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" ' +
                    'stroke="currentColor" stroke-width="2.4" stroke-linecap="round" ' +
                    'aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
                    '</button>'
                : '') +
            '<button type="button" class="sd-upload-from-gallery" data-pe-gallery="' + slot + '" ' +
                'data-pe-gallery-slot="' + slot + '" ' +
                'title="从图库里挑一张图放到这个槽位">' +
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
                'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/>' +
                '<path d="m4.5 18.5 5-5 4 4 3-3 3 3"/></svg>从图库选取</button>' +
            '</div>';
    }

    /** Build (or rebuild) the editor window and show it. */
    function ensureEditorWindow() {
        if (typeof window.WinBox !== 'function') return null;
        if (EDITOR.winbox && EDITOR.winbox.window && EDITOR.winbox.window.isConnected) {
            if (EDITOR.winbox.hidden) EDITOR.winbox.show();
            return EDITOR.winbox;
        }
        const wb = new window.WinBox(editorOptions());
        EDITOR.winbox = wb;
        const body = document.createElement('div');
        body.className = 'winbox-content-wrapper';
        body.id = 'peBody';
        wb.body.textContent = '';
        wb.body.appendChild(body);
        wb.onclose = () => {
            EDITOR.winbox = null;
        };
        return wb;
    }

    /** Draw the editor's body and wire it up. */
    function renderEditor() {
        const wb = EDITOR.winbox;
        if (!wb || !wb.body) return;
        const body = el('peBody') || wb.body.querySelector('.winbox-content-wrapper');
        if (!body) return;
        body.innerHTML = editorMarkup();
        bindEditor(body);
    }

    /**
     * Repaint only the parts that a picture upload changes.
     *
     * A full re-render would take the caret out of the title field the
     * user is typing in — so the upload slots and the thumbnail preview
     * are swapped in place, and the text fields are left alone.
     */
    function refreshUploadSlots() {
        const body = el('peBody');
        if (!body) return;

        if (isInstructionEditor()) {
            const wrap = body.querySelector('[data-pe-pool]');
            if (wrap) {
                wrap.innerHTML = POOL_SLOTS.map(poolRowHtml).join('');
                bindUploadSlots(wrap);
            }
        } else {
            const grid = body.querySelector('.sd-upload-grid');
            if (grid) {
                grid.innerHTML = SLOTS.map((slot) =>
                    uploadSlot(slot.key, slot.label, EDITOR[slot.key], slot.key === 'gen')).join('');
                bindUploadSlots(grid);
            }
        }

        // The preview is the card's own layout — the same markup, so
        // what is previewed is what the card will show.
        const preview = body.querySelector('.sd-cover-preview');
        if (preview) {
            const fresh = document.createElement('div');
            fresh.innerHTML = previewBentoHtml();
            const next = fresh.firstElementChild;
            if (next) {
                preview.replaceWith(next);
            }
        }
    }

    function bindEditor(body) {
        const titleInput = body.querySelector('#peTitle');
        const contentInput = body.querySelector('#peContent');

        if (titleInput) {
            titleInput.addEventListener('input', () => {
                EDITOR.title = titleInput.value;
            });
        }
        if (contentInput) {
            contentInput.addEventListener('input', () => {
                EDITOR.content = contentInput.value;
            });
        }

        bindUploadSlots(body);

        const save = body.querySelector('[data-pe-save]');
        if (save) save.addEventListener('click', () => saveScheme());

        const del = body.querySelector('[data-pe-delete]');
        if (del) {
            del.addEventListener('click', () => {
                const s = store();
                if (!s || !EDITOR.id) return;
                s.remove(EDITOR.id)
                    .then(() => {
                        reportOk('提示词已删除');
                        closeEditor();
                    })
                    .catch((err) => reportError('删除失败', err));
            });
        }
    }

    /** Wire the three upload slots. */
    /**
     * Wire the three upload slots.
     *
     * Picking a picture marks its slot as **changed** — that is what
     * tells the save routine to upload it again. A picture that is
     * already in the library keeps its own id; the slot only remembers
     * that the user swapped it.
     */
    function bindUploadSlots(scope) {
        // 每个槽位重画后都会重新绑定。用 onclick 属性赋值，避免
        // 事件委托的监听绑在旧节点上导致「从图库选取」点击没反应。
        scope.querySelectorAll('[data-pe-gallery]').forEach((button) => {
            button.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (window.MagpiePromptPresets && typeof window.MagpiePromptPresets.openGallerySlot === 'function') {
                    window.MagpiePromptPresets.openGallerySlot(button.dataset.peGallery);
                }
            };
        });

        scope.querySelectorAll('[data-pe-upload]').forEach((input) => {
            input.addEventListener('change', (event) => {
                const file = event.target.files && event.target.files[0];
                if (!file) return;
                const slot = input.dataset.peUpload;
                const reader = new FileReader();
                reader.onload = (e) => {
                    const result = e.target && e.target.result;
                    if (typeof result !== 'string') return;
                    if (!SLOTS.some((s) => s.key === slot)) return;
                    EDITOR[slot] = result;
                    if (EDITOR.galleryPicked) delete EDITOR.galleryPicked[slot];
                    EDITOR.changed[slot] = true;
                    refreshUploadSlots();
                };
                reader.readAsDataURL(file);
            });
        });

        // The 「×」 on a filled slot — the picture goes away.
        scope.querySelectorAll('[data-pe-remove]').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const slot = button.dataset.peRemove;
                if (!SLOTS.some((s) => s.key === slot)) return;
                EDITOR[slot] = '';
                EDITOR[slot + 'ImageId'] = null;
                if (EDITOR.galleryPicked) delete EDITOR.galleryPicked[slot];
                EDITOR.changed[slot] = true;
                refreshUploadSlots();
            });
        });

        // ── 指令四模块池格 ──────────────────────────────────────
        if (!EDITOR.pool) EDITOR.pool = emptyPool();
        scope.querySelectorAll('[data-pe-pool-gallery]').forEach((button) => {
            button.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                const target = String(button.dataset.pePoolGallery || '');
                if (window.MagpiePromptPresets && typeof window.MagpiePromptPresets.openGalleryPoolCell === 'function') {
                    window.MagpiePromptPresets.openGalleryPoolCell(target);
                }
            };
        });
        scope.querySelectorAll('[data-pe-pool-upload]').forEach((input) => {
            input.addEventListener('change', (event) => {
                const file = event.target.files && event.target.files[0];
                if (!file) return;
                const type = input.dataset.pePoolUpload;
                const rawIndex = String(input.dataset.pePoolIndex || 'new');
                if (!POOL_SLOTS.some((s) => s.type === type)) return;
                const reader = new FileReader();
                reader.onload = (e) => {
                    const result = e.target && e.target.result;
                    if (typeof result !== 'string') return;
                    if (!EDITOR.pool) EDITOR.pool = emptyPool();
                    const cell = {
                        src: result, imageId: null, dirty: true, gallery: false,
                        uid: 'p' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
                    };
                    if (rawIndex === 'new') {
                        EDITOR.pool[type].push(cell);
                    } else {
                        const idx = Number(rawIndex);
                        if (idx >= 0 && idx < EDITOR.pool[type].length) EDITOR.pool[type][idx] = cell;
                        else EDITOR.pool[type].push(cell);
                    }
                    refreshUploadSlots();
                };
                reader.readAsDataURL(file);
            });
        });
        scope.querySelectorAll('[data-pe-pool-remove]').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const parts = String(button.dataset.pePoolRemove || '').split(':');
                const type = parts[0];
                const idx = Number(parts[1]);
                if (!POOL_SLOTS.some((s) => s.type === type)) return;
                if (idx >= 0 && EDITOR.pool && EDITOR.pool[type]) {
                    EDITOR.pool[type].splice(idx, 1);
                }
                refreshUploadSlots();
            });
        });
        scope.querySelectorAll('[data-pe-pool-add]').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const type = button.dataset.pePoolAdd;
                const row = button.closest('[data-pe-pool-row]');
                const input = row && row.querySelector('[data-pe-pool-index="new"]');
                if (input) input.click();
            });
        });
    }

    /**
     * Save the scheme.
     *
     * The pictures go to the gallery first — they are pictures, so they
     * live with the other pictures — and then the scheme is written
     * with the ids they got back.
     *
     * Only the slots the user actually touched are uploaded again; the
     * ones they did not touch keep the picture they already had. The
     * slot a picture lands in is **its own** — the old code packed the
     * pictures into an array and dropped the empty ones, so a scheme
     * with a reference and a result but no second reference put the
     * result into the *second reference* column and left the result
     * column empty.
     */
    async function saveScheme() {
        if (EDITOR.saving) return;
        const s = store();
        if (!s) return;

        const title = String(EDITOR.title || '').trim();
        const content = String(EDITOR.content || '').trim();
        if (!content) {
            reportError('保存失败', '提示词文案不能为空');
            return;
        }

        EDITOR.saving = true;
        try {
            const instructionMode = isInstructionEditor();
            let poolImagesPayload = null;
            const poolOwnImages = [];
            if (instructionMode) {
                if (!EDITOR.pool) EDITOR.pool = emptyPool();
                const pending = [];
                poolFlatCells(EDITOR.pool).forEach((flat) => {
                    const cell = flat.cell;
                    if (!cell) return;
                    if (cell.gallery && Number(cell.imageId) > 0) {
                        pending.push({ kind: 'ready', slotType: flat.slotType, cell: cell, imageId: Number(cell.imageId) });
                    } else if (cell.dirty && cell.src) {
                        pending.push({ kind: 'upload', slotType: flat.slotType, cell: cell });
                    } else if (Number(cell.imageId) > 0) {
                        pending.push({ kind: 'ready', slotType: flat.slotType, cell: cell, imageId: Number(cell.imageId) });
                    }
                });
                const uploadsPool = [];
                pending.forEach((item, i) => {
                    if (item.kind !== 'upload') return;
                    item.uploadKey = 'pool_' + item.slotType + '_' + i;
                    item.uploadIndex = uploadsPool.length;
                    uploadsPool.push(item);
                });
                for (const item of uploadsPool) {
                    const blob = await dataUrlToBlob(item.cell.src);
                    item.blob = blob;
                    if (!blob) item.dead = true;
                }
                const liveUploads = uploadsPool.filter((i) => i.blob && !i.dead);
                if (liveUploads.length && typeof s.uploadAssets === 'function') {
                    const assets = await s.uploadAssets(liveUploads.map((i) => ({
                        slot: i.uploadKey, key: i.uploadKey, blob: i.blob,
                    })));
                    const bySlot = {};
                    (assets || []).forEach((asset, index) => {
                        if (!asset || !asset.imageId) return;
                        const key = asset.slot || (liveUploads[index] && liveUploads[index].uploadKey) || '';
                        if (key) bySlot[key] = Number(asset.imageId);
                    });
                    liveUploads.forEach((item) => {
                        const id = bySlot[item.uploadKey];
                        if (id > 0) {
                            item.cell.imageId = id;
                            item.cell.dirty = false;
                            poolOwnImages.push(id);
                        } else {
                            item.dead = true;
                        }
                    });
                } else {
                    // 没有上传通道时本地新图无 id 可存 —— 整格丢弃，不留假引用。
                    liveUploads.forEach((i) => { i.dead = true; });
                }
                poolImagesPayload = [];
                POOL_SLOTS.forEach((slot) => {
                    ((EDITOR.pool && EDITOR.pool[slot.type]) || []).forEach((cell) => {
                        const id = Number(cell && cell.imageId);
                        if (!(id > 0)) return;
                        if (slot.type === 'fourView' && poolImagesPayload.some((e) => e.slotType === 'fourView')) return;
                        poolImagesPayload.push({ imageId: id, slotType: slot.type });
                    });
                });
            }
            // ── 1. 上传用户新选的那几张图 ──────────────────────
            // 每个槽位记住自己的图片 —— 上传的结果按槽位对号入座，
            // 不会再因为少了一张就把后面的图错位。
            const ids = {
                ref1: EDITOR.ref1ImageId,
                ref2: EDITOR.ref2ImageId,
                gen: EDITOR.genImageId,
            };

            const changed = instructionMode ? [] : SLOTS.filter((slot) => EDITOR.changed[slot.key]);
            const uploads = [];
            // 这张卡**自己拥有**的图片 —— 删卡片时只删这些。用户从项目
            // 图库里挑来的图只是被引用，不该跟着卡片一起消失。
            const ownImages = [];
            for (const slot of changed) {
                // 从图库直接选取的槽位只引用现成图片，不重新上传。
                if (EDITOR.galleryPicked && EDITOR.galleryPicked[slot.key]) continue;
                const blob = await dataUrlToBlob(EDITOR[slot.key]);
                if (!blob) {
                    // 空槽位 = 用户把这张图拿掉了。
                    ids[slot.key] = null;
                    continue;
                }
                uploads.push({ slot: slot.key, key: slot.key, blob: blob });
            }

            if (uploads.length && typeof s.uploadAssets === 'function') {
                const assets = await s.uploadAssets(uploads);
                // 服务端把槽位名原样带回来 —— 按名字对号入座。
                // 万一少回了一张，后面的图就宁可不上传，也不能错位
                // 到别的槽位上去。
                const used = new Set();
                assets.forEach((asset, index) => {
                    if (!asset) return;
                    // 名字对得上就用名字；老服务端没有名字就按顺序。
                    let key = asset.slot || '';
                    if (!key || ids[key] === undefined) {
                        key = (uploads[index] && uploads[index].key) || '';
                    }
                    if (!key || ids[key] === undefined) return;
                    used.add(key);
                    ids[key] = asset.imageId ? asset.imageId : null;
                    // 这是**为这张卡上传**的图 —— 删卡片时它该跟着走。
                    if (asset.imageId) ownImages.push(asset.imageId);
                });
                // 没有回应的槽位 = 这张图没传上去 —— 宁可空着，
                // 也不能留着上一张图冒充它。
                uploads.forEach((upload) => {
                    if (!used.has(upload.key)) ids[upload.key] = null;
                });
            }

            // ── 2. 写入提示词 ──────────────────────────────
            const payload = {
                title: title,
                content: content,
                category: EDITOR.category,
                // A saved scheme is a favorite — the composer shows it
                // under 「我的收藏」, and so does the workspace panel.
                favorite: true,
            };
            // 旧数据的拼贴封面 —— 用户换了图就把它撤掉（卡片用的是
            // 那几张原图），没换图就留着它。
            if (changed.length && EDITOR.coverImageId != null) {
                payload.coverImageId = null;
            }

            // 只有用户动过的槽位才写回去 —— 没动过的保持原样。
            changed.forEach((slot) => {
                const key = slot.key + 'ImageId';
                payload[key] = ids[slot.key];
            });
            if (instructionMode) {
                payload.poolImages = poolImagesPayload || [];
                // 旧 ref1/ref2 已迁入四模块池 —— 保存时清空旧列，
                // 否则前端兼容映射会把用户刚删掉的池图按 ref1/ref2 复活。
                payload.ref1ImageId = null;
                payload.ref2ImageId = null;
                payload.genImageId = null;
                if (EDITOR.coverImageId != null) payload.coverImageId = null;
            }

            // 这张卡自己拥有的图片 —— 服务端靠它决定删卡片时能删哪些图。
            const allOwnImages = ownImages.concat(poolOwnImages);
            if (allOwnImages.length) payload.ownImages = allOwnImages;
            else if (instructionMode) payload.ownImages = [];

            let saved = null;
            if (EDITOR.id) {
                saved = await s.update(EDITOR.id, payload);
            } else {
                // 新建的方案：没选图的槽位直接是空的。
                if (!instructionMode) {
                    SLOTS.forEach((slot) => {
                        const key = slot.key + 'ImageId';
                        if (payload[key] === undefined) payload[key] = ids[slot.key];
                    });
                }
                saved = await s.add(content, EDITOR.category, Object.assign({}, payload, {
                    // 新建必须真的新增：同标题/同文案不能把旧卡覆盖掉。
                    createOnly: true,
                }));
            }

            // 分类不能被静默改掉 —— 旧后端不认识 'instruction' 时会把它
            // 降级成 'image' 存下来，用户就看到「新建的指令跑去了提示词
            // 里、指令页是空的」。保存后核对一遍服务端回的分类，不一致
            // 就按新建时选的分类纠正一次。
            if (saved && saved.id && saved.category !== EDITOR.category &&
                typeof s.update === 'function') {
                await s.update(saved.id, { category: EDITOR.category });
            }

            // 保存成功后让新卡立刻可见 —— 搜索或分类筛选会把它藏起来，
            // 用户就会看到「已保存」但列表没变化。
            STATE.library = EDITOR.category === 'instruction' ? 'instructions' : 'prompts';
            STATE.scope = 'active';
            STATE.search = '';
            STATE.category = 'all';

            reportOk(EDITOR.category === 'instruction'
                ? (EDITOR.id ? '指令已更新' : '指令已保存')
                : (EDITOR.id ? '提示词已更新' : '提示词已保存'));
            closeEditor();
        } catch (err) {
            reportError('保存失败', err);
        } finally {
            EDITOR.saving = false;
        }
    }

    /** Close the editor window. */
    function closeEditor() {
        const wb = EDITOR.winbox;
        if (wb && wb.window && wb.window.isConnected) wb.close();
        EDITOR.winbox = null;
        EDITOR.id = null;
        EDITOR.category = 'image';
        EDITOR.title = '';
        EDITOR.content = '';
        EDITOR.ref1 = '';
        EDITOR.ref2 = '';
        EDITOR.gen = '';
        EDITOR.legacyCover = '';
        EDITOR.changed = {};
        EDITOR.galleryPicked = {};
        EDITOR.coverImageId = null;
        EDITOR.ref1ImageId = null;
        EDITOR.ref2ImageId = null;
        EDITOR.genImageId = null;
        EDITOR.pool = emptyPool();
    }

    /**
     * Open the editor.
     *
     * An existing scheme brings its pictures along — the slots show
     * them, so the user can see what is set and swap one of them. The
     * pictures stay in the library where they are; only the ones the
     * user replaces are uploaded again on save.
     *
     * @param {object|null} scheme the scheme to edit, or null for a new one
     */
    function openEditor(scheme) {
        const wb = ensureEditorWindow();
        if (!wb) {
            reportError('打开失败', '窗口组件未加载');
            return;
        }
        EDITOR.changed = {};
        EDITOR.galleryPicked = {};
        EDITOR.category = scheme && scheme.category === 'instruction'
            ? 'instruction' : currentCategory();
        if (scheme) {
            EDITOR.id = scheme.id;
            EDITOR.title = scheme.title || '';
            EDITOR.content = scheme.content || '';
            EDITOR.coverImageId = scheme.coverImageId == null ? null : scheme.coverImageId;
            // The three originals are already in the library — their
            // ids are kept, so saving does not upload them a second
            // time.
            EDITOR.ref1ImageId = scheme.ref1ImageId == null ? null : scheme.ref1ImageId;
            EDITOR.ref2ImageId = scheme.ref2ImageId == null ? null : scheme.ref2ImageId;
            EDITOR.genImageId = scheme.genImageId == null ? null : scheme.genImageId;
            // The pictures themselves come back into the slots — the
            // user has to see them to know what they are replacing.
            EDITOR.ref1 = scheme.ref1 || '';
            EDITOR.ref2 = scheme.ref2 || '';
            EDITOR.gen = scheme.gen || '';
            // 旧方案只有一张拼贴封面 —— 先拿它顶着，等用户自己放图。
            EDITOR.legacyCover = (scheme.ref1 || scheme.ref2 || scheme.gen)
                ? '' : (scheme.cover || '');
        } else {
            EDITOR.id = null;
            EDITOR.title = '';
            EDITOR.content = '';
            EDITOR.ref1 = '';
            EDITOR.ref2 = '';
            EDITOR.gen = '';
            EDITOR.legacyCover = '';
            EDITOR.coverImageId = null;
            EDITOR.ref1ImageId = null;
            EDITOR.ref2ImageId = null;
            EDITOR.genImageId = null;
        }
        EDITOR.pool = scheme ? editorPoolFromItem(scheme) : emptyPool();
        renderEditor();
    }

    /* ═══════════════════════════════════════════════════════════════
       IMPORT / EXPORT
       A scheme is worth nothing if it cannot leave the machine. The
       export is a JSON file — the wording, the name and the cover as a
       data URL — so it opens anywhere, and the import puts it back into
       the library (the cover goes through the gallery's own import, so
       it becomes a real picture again).
       ═══════════════════════════════════════════════════════════════ */

    const EXPORT_VERSION = 1;

    /**
     * Write the schemes to a file.
     *
     * Both halves of the panel go together — prompts and instructions
     * live in the same library, so one export carries both (including
     * archived ones), with each record's ``category`` preserved.
     *
     * The cover is fetched from the library and inlined as a data URL,
     * so the file is self-contained — no picture is left behind on the
     * machine it came from.
     */
    async function exportPrompts() {
        const s = store();
        if (!s) return;
        // favoritesWithMeta() is the full saved-library view (active +
        // archived, prompts + instructions); fall back to panelItems()
        // for minimal stubs that only implement the panel accessors.
        const items = typeof s.favoritesWithMeta === 'function'
            ? s.favoritesWithMeta() : panelItems();
        if (!items.length) {
            reportOk('没有可导出的提示词或指令');
            return;
        }

        const records = [];
        for (const item of items) {
            const record = {
                title: item.title || '',
                content: item.content || '',
                category: item.category || 'image',
                favorite: true,
                cover: '',
                // The three originals — the card's layout depends on
                // them, so they travel with the file as well.
                ref1: '',
                ref2: '',
                gen: '',
                poolImages: [],
            };
            // The cover comes from the library — it is fetched and
            // inlined, so the exported file does not depend on this
            // machine's pictures.
            if (item.cover) {
                const dataUrl = await fetchImageAsDataUrl(item.cover);
                if (dataUrl) record.cover = dataUrl;
            }
            if (item.ref1) {
                const dataUrl = await fetchImageAsDataUrl(item.ref1);
                if (dataUrl) record.ref1 = dataUrl;
            }
            if (item.ref2) {
                const dataUrl = await fetchImageAsDataUrl(item.ref2);
                if (dataUrl) record.ref2 = dataUrl;
            }
            if (item.gen) {
                const dataUrl = await fetchImageAsDataUrl(item.gen);
                if (dataUrl) record.gen = dataUrl;
            }
            for (const entry of poolImagesFromItem(item)) {
                const url = poolThumbUrl(entry.imageId);
                if (!url) continue;
                const dataUrl = await fetchImageAsDataUrl(url);
                if (dataUrl) record.poolImages.push({ slotType: entry.slotType, image: dataUrl });
            }
            records.push(record);
        }

        const payload = {
            magpie: 'prompts',
            version: EXPORT_VERSION,
            exportedAt: new Date().toISOString(),
            prompts: records,
        };

        const blob = new Blob([JSON.stringify(payload, null, 2)],
            { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'magpie-prompts-' + stamp() + '.json';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        // The URL is revoked on the next tick — revoking it right away
        // can cancel the download in some browsers.
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        reportOk('已导出 ' + records.length + ' 条提示词/指令');
    }

    /** A file name stamp — 2026-11-10-1345. */
    function stamp() {
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
            '-' + pad(d.getHours()) + pad(d.getMinutes());
    }

    /**
     * Fetch a picture and return it as a data URL.
     *
     * The picture comes from the gallery on this machine, so it is
     * readable — but a failure must not abort the whole export.
     */
    async function fetchImageAsDataUrl(url) {
        try {
            const response = await fetch(url);
            if (!response.ok) return '';
            const blob = await response.blob();
            return await blobToDataUrl(blob);
        } catch (_err) {
            return '';
        }
    }

    /** A Blob as a data URL. */
    function blobToDataUrl(blob) {
        return new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => resolve('');
            reader.readAsDataURL(blob);
        });
    }

    /**
     * Read a file and put its schemes back into the library.
     *
     * Both the format this module writes and a plain list of prompts are
     * accepted — a file the user wrote by hand should work too.
     */
    async function importPrompts(file) {
        const s = store();
        if (!s) return;
        let payload;
        try {
            payload = JSON.parse(await file.text());
        } catch (_err) {
            reportError('导入失败', '文件不是有效的 JSON');
            return;
        }

        const records = normalizeImport(payload);
        if (!records.length) {
            reportError('导入失败', '文件里没有提示词或指令');
            return;
        }

        let imported = 0;
        for (const record of records) {
            const content = String(record.content || '').trim();
            if (!content) continue;
            try {
                const options = {
                    title: String(record.title || '').trim(),
                    favorite: record.favorite !== false,
                };
                // The cover goes back into the library first — it is a
                // picture, and the prompt only remembers its id.
                if (record.cover) {
                    const blob = await dataUrlToBlob(record.cover);
                    if (blob && typeof s.uploadCover === 'function') {
                        const uploaded = await s.uploadCover(blob);
                        options.coverImageId = uploaded.imageId;
                    }
                }
                // The three originals go in as well — the card's layout
                // is built from them, not from the stitched cover.
                // 每个槽位记住自己的图 —— 上传的结果按槽位对号入座，
                // 少了第二张参考图也不会让生成图错位。
                const uploads = [];
                for (const slot of SLOTS) {
                    if (!record[slot.key]) continue;
                    const blob = await dataUrlToBlob(record[slot.key]);
                    if (blob) uploads.push({ slot: slot.key, key: slot.key, blob: blob });
                }
                if (uploads.length && typeof s.uploadAssets === 'function') {
                    const uploaded = await s.uploadAssets(uploads);
                    // 按槽位名对号入座 —— 少传一张也不会错位。
                    uploaded.forEach((asset, index) => {
                        if (!asset) return;
                        const key = asset.slot || (uploads[index] && uploads[index].key) || '';
                        if (!key) return;
                        options[key + 'ImageId'] = asset.imageId;
                    });
                }
                // 指令四模块池图：逐张内联图重新上传，按 slotType 落 poolImages。
                const poolEntries = Array.isArray(record.poolImages) ? record.poolImages : [];
                if (poolEntries.length && typeof s.uploadAssets === 'function') {
                    const poolUploads = [];
                    for (let pi = 0; pi < poolEntries.length; pi += 1) {
                        const entry = poolEntries[pi] || {};
                        const slotType = entry.slotType;
                        if (!POOL_SLOTS.some((sl) => sl.type === slotType)) continue;
                        const src = entry.image || entry.dataUrl || entry.src || entry.url || '';
                        const blob = src ? await dataUrlToBlob(src) : null;
                        if (blob) poolUploads.push({ slot: 'pool_' + slotType + '_' + pi, key: 'pool_' + slotType + '_' + pi, blob: blob, slotType: slotType });
                    }
                    if (poolUploads.length) {
                        const uploadedPool = await s.uploadAssets(poolUploads);
                        const bySlot = {};
                        uploadedPool.forEach((asset, index) => {
                            if (!asset || !asset.imageId) return;
                            const key = asset.slot || (poolUploads[index] && poolUploads[index].slot) || '';
                            if (key) bySlot[key] = Number(asset.imageId);
                        });
                        options.poolImages = poolUploads.filter((u) => bySlot[u.slot] > 0)
                            .map((u) => ({ imageId: bySlot[u.slot], slotType: u.slotType }));
                        options.ownImages = options.poolImages.map((e) => e.imageId);
                    }
                } else if ((record.category || 'image') === 'instruction' &&
                    (options.ref1ImageId || options.ref2ImageId)) {
                    // 旧版导出文件：ref1→四视图、ref2→卖点图。
                    options.poolImages = [];
                    if (options.ref1ImageId) options.poolImages.push({ imageId: Number(options.ref1ImageId), slotType: 'fourView' });
                    if (options.ref2ImageId) options.poolImages.push({ imageId: Number(options.ref2ImageId), slotType: 'sellingPoint' });
                }
                await s.add(content, record.category || 'image', options);
                imported += 1;
            } catch (err) {
                reportError('导入失败', err);
                return;
            }
        }
        reportOk('已导入 ' + imported + ' 条提示词/指令');
    }

    /**
     * The prompt/instruction list of an imported file, whatever shape it
     * came in. A file may also carry instructions under ``instructions``.
     */
    function normalizeImport(payload) {
        if (Array.isArray(payload)) return payload;
        if (payload && Array.isArray(payload.prompts)) {
            const list = payload.prompts.slice();
            if (Array.isArray(payload.instructions)) {
                payload.instructions.forEach((item) => {
                    if (item && !item.category) {
                        list.push(Object.assign({}, item, { category: 'instruction' }));
                    } else {
                        list.push(item);
                    }
                });
            }
            return list;
        }
        if (payload && Array.isArray(payload.items)) return payload.items;
        if (payload && typeof payload.content === 'string') return [payload];
        return [];
    }

    /** A data URL as a Blob. */
    function dataUrlToBlob(dataUrl) {
        // An empty slot is not a picture — it means the user took the
        // picture away. It must come back as ``null``, not as an empty
        // image: an empty blob would be uploaded as a broken picture.
        if (!dataUrl || typeof dataUrl !== 'string') return null;
        if (dataUrl.indexOf(',') < 0) return null;
        try {
            const parts = String(dataUrl).split(',');
            const mime = /:(.*?);/.exec(parts[0]);
            const type = mime ? mime[1] : 'image/png';
            const binary = atob(parts[1] || '');
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
            return new Blob([bytes], { type: type });
        } catch (_err) {
            return null;
        }
    }

    /* ═══════════════════════════════════════════════════════════════
       WIRING
       ═══════════════════════════════════════════════════════════════ */

    /**
     * Repaint the panel whenever the prompts change.
     *
     * The store broadcasts after every write — a scheme saved in the
     * editor, a favorite cancelled in the composer, a scheme deleted —
     * and the panel follows along.
     *
     * The search box keeps its text: the user is halfway through a
     * keyword, and a scheme appearing must not wipe it.
     */
    function subscribe() {
        const s = store();
        if (!s || EDITOR._subscribed) return;
        EDITOR._subscribed = true;

        const repaint = () => {
            const host = el('wsPromptsPanel');
            if (!host) return;
            // The panel is rebuilt from scratch, so the search text has
            // to be put back into the new field.
            renderPanel();
        };

        if (typeof s.onChange === 'function') {
            s.onChange(repaint);
            return;
        }
        const eventName = s.CHANGE_EVENT || 'magpie:prompts-changed';
        document.addEventListener(eventName, repaint);
    }

    function init() {
        // 恢复上次选择的库与排布方式 —— 刷新之后还是原样。
        STATE.library = readLibrary();
        STATE.view = readView();
        renderPanel();
        subscribe();
        const s = store();
        if (s && s.ready && typeof s.ready.then === 'function') {
            s.ready.then(() => renderPanel()).catch(() => {});
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    function openGalleryPoolCell(target) {
        const parts = String(target || '').split(':');
        const type = parts[0];
        const rawIndex = parts.length > 1 ? parts[1] : 'new';
        if (!POOL_SLOTS.some((s) => s.type === type)) return;
        if (!window.MagpieGalleryPicker) {
            reportError('打开失败', '图库选择器未加载');
            return;
        }
        if (!EDITOR.pool) EDITOR.pool = emptyPool();
        const picked = [];
        POOL_SLOTS.forEach((s) => {
            ((EDITOR.pool && EDITOR.pool[s.type]) || []).forEach((c) => {
                if (c && Number(c.imageId) > 0) picked.push(Number(c.imageId));
            });
        });
        const slotDef = POOL_SLOTS.find((s) => s.type === type);
        window.MagpieGalleryPicker.open({
            title: '从图库选取' + (slotDef ? slotDef.label : type),
            multiple: false,
            pickedIds: [...new Set(picked)],
            onPick: (items) => {
                const image = items && items[0];
                if (!image) return;
                const cell = {
                    src: image.url || ('/api/thumb/' + image.id + '?w=400'),
                    imageId: Number(image.id),
                    dirty: false, gallery: true,
                    uid: 'p' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
                };
                if (rawIndex === 'new' || type === 'fourView') {
                    if (type === 'fourView') EDITOR.pool[type] = [cell];
                    else EDITOR.pool[type].push(cell);
                } else {
                    const idx = Number(rawIndex);
                    if (idx >= 0 && idx < EDITOR.pool[type].length) EDITOR.pool[type][idx] = cell;
                    else EDITOR.pool[type].push(cell);
                }
                refreshUploadSlots();
            },
        });
    }

    window.MagpiePromptPresets = {
        openEditor: openEditor,
        closeEditor: closeEditor,
        renderPanel: renderPanel,
        renderList: renderPromptList,
        items: panelItems,
        library: isInstructionLibrary,
        exportPrompts: exportPrompts,
        importPrompts: importPrompts,
        // 把一张卡填进输入栏：文案 + 参考图。测试也用它。
        applyToComposer: applyToComposer,
        openGalleryPoolCell: openGalleryPoolCell,
        poolImagesFromItem: poolImagesFromItem,
        // 图库选取按钮用 inline handler —— 槽位会反复重画，这种方式
        // 不会因为事件监听绑在旧节点上而失效。
        openGallerySlot: function (slot) {
            const def = SLOTS.find((s) => s.key === slot);
            if (!def) return;
            if (!window.MagpieGalleryPicker) {
                reportError('打开失败', '图库选择器未加载');
                return;
            }
            window.MagpieGalleryPicker.open({
                title: '从图库选取' + def.label,
                multiple: false,
                pickedIds: [...new Set(SLOTS.map((s) => EDITOR[s.key + 'ImageId'])
                    .filter((id) => id != null))],
                onPick: (items) => {
                    const image = items && items[0];
                    if (!image) return;
                    EDITOR[slot] = image.url || ('/api/thumb/' + image.id + '?w=400');
                    EDITOR[slot + 'ImageId'] = Number(image.id);
                    EDITOR.changed[slot] = true;
                    EDITOR.galleryPicked = EDITOR.galleryPicked || {};
                    EDITOR.galleryPicked[slot] = true;
                    refreshUploadSlots();
                },
            });
        },
    };

    // Inline handlers in gallery.html call this by name.
    window.renderWorkspacePrompts = renderPanel;
})(window);
