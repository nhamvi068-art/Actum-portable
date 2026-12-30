/**
 * MagpiePromptManager — the 我的提示词 window.
 *
 * Ported from OpenTu's PromptHistoryTool (tools/tools/prompt-history): a
 * window that lists every saved prompt, grouped by generation category, and
 * lets the user pin, edit, copy and delete them.
 */

(function (window) {
    'use strict';

    const el = (id) => document.getElementById(id);

    const CATEGORY_TABS = [
        { value: 'all', label: '全部' },
        { value: 'image', label: '图片' },
        { value: 'video', label: '视频' },
        { value: 'audio', label: '音频' },
        { value: 'text', label: '文本' },
        { value: 'agent', label: 'Agent' },
    ];

    const STATE = {
        category: 'all',
        // 这次 open 允许的分类范围（null = 全部）。
        //
        // 批量画布的「提示词库」只需要图片提示词，打开时传
        // ``categories: ['image']``，页签和新建时的分类下拉都跟着收窄。
        // 输入栏等其他入口不传，行为不变。
        categories: null,
        // 「历史提示词」/「我的收藏」分组。
        group: 'history',        // 'history' | 'favorite'
        keyword: '',
        editingId: null,
        draft: '',
        draftCategory: 'image',
        winbox: null,
        // 选一条提示词时调用它 —— 参数是那条提示词的正文。
        //
        // 没有它的时候窗口就是个「管理器」（复制 / 编辑 / 删除）。
        // 有它的时候（比如批量画布的「全部提示词」按钮）点一条就把
        // 它**交回去** —— 调用方决定是插入光标处还是整段替换。
        //
        // 为什么做成回调而不是让调用方自己去读列表：窗口是**共享**的
        // —— 打开着的时候输入栏的「我的提示词」也在用它，状态是同一份。
        // 回调只跟着这一次 open 调用走，不会互相污染。
        onPick: null,
    };

    function store() {
        return window.MagpiePromptStore || null;
    }

    /**
     * Ask the user for a line of text.
     *
     * The native ``window.prompt`` is **unusable** in this app — it runs
     * in a webview, Chromium's modal dialogs are disabled and the call
     * returns an empty string, so the action is silently cancelled.
     * ``app-dialog.js`` wraps the real DOM dialog for exactly this reason.
     *
     * @param {string} message
     * @param {string} [value]  The initial value.
     * @param {string} [placeholder]
     * @returns {Promise<string|null>}
     */
    function askText(message, value, placeholder) {
        const dialog = window.MagpieDialog;
        if (!dialog || typeof dialog.ask !== 'function') {
            return Promise.resolve(null);
        }
        return dialog.ask(message, value, placeholder);
    }

    /**
     * Report a failed write.
     *
     * The prompts live on the server, so a write can fail (the gallery is
     * shutting down, the disk is full). The user has to hear about it —
     * a silent failure would leave the list showing a state the server
     * never stored.
     */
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

    function icon(name, size) {
        const px = size || 14;
        const paths = {
            pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
            pinOff: '<path d="M12 17v5"/><path d="M15 9.34V6h1a2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/>',
            trash: '<path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
            edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>',
            copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
            search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
            plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
            close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
            history: '<path d="M3 3v6h6"/><path d="M3.5 13a9 9 0 1 0 2.6-6.4L3 9"/><path d="M12 7v5l4 2"/>',
            star: '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>',
            starOff: '<path d="M8.3 10c.2-.1.4-.3.6-.5l1.1-2.2a.5.5 0 0 1 .9 0l1.1 2.2c.2.2.4.4.6.5l2.4.3c.5.1.7.7.3 1l-1.7 1.7"/><path d="m2 2 20 20"/><path d="M11.5 21a2 2 0 0 1-1 0l-2.6-1.4a2 2 0 0 0-1.8 0L3 21"/><path d="m3 3 2.6 1.4a2 2 0 0 0 1.8 0L10 3"/><path d="m14.5 3.4 2.6 1.4c.3.2.6.2.9.1"/><path d="M9 17.2 6.6 18.6c-.3.2-.6.2-.9.1"/><path d="m17.7 17.7-1.4 1.1"/><path d="m15 12 4-3"/><path d="M8.5 12.3 5 15"/>',
        };
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (paths[name] || '') + '</svg>';
    }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function categoryLabel(category) {
        const labels = (store() && store().CATEGORY_LABELS) || {};
        return labels[category] || category;
    }

    /** 按这次 open 的范围过滤后的分类页签。 */
    function visibleCategoryTabs() {
        const scope = STATE.categories;
        if (!scope || !scope.length) return CATEGORY_TABS;
        return CATEGORY_TABS.filter((tab) =>
            tab.value === 'all' || scope.indexOf(tab.value) >= 0);
    }

    function formatTime(value) {
        try {
            return new Intl.DateTimeFormat('zh-CN', {
                month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
            }).format(new Date(value));
        } catch (_err) {
            return '';
        }
    }

    function currentRecords() {
        const s = store();
        if (!s) return [];
        // 「我的收藏」does not filter by category — a starred prompt is
        // worth finding whatever its type is.
        //
        // 已归档的提示词不在这里 —— 归档就是把它收起来，只有工作区
        // 面板的「已归档」里还找得到它。
        const scope = STATE.categories;
        let records;
        if (STATE.group === 'favorite') {
            records = typeof s.activeFavorites === 'function'
                ? s.activeFavorites() : s.favorites();
            // 收藏页也要遵守这次 open 的范围（画布只关心图片提示词）。
            if (scope && scope.length) {
                records = records.filter((r) => scope.indexOf(r.category) >= 0);
            }
        } else {
            records = s.list(STATE.category);
        }
        const keyword = STATE.keyword.trim().toLowerCase();
        if (keyword) {
            records = records.filter((r) => r.content.toLowerCase().includes(keyword));
        }
        return records;
    }

    /* ── Rendering ──────────────────────────────────────────────────── */

    function renderBody() {
        const body = el('pmBody');
        if (!body) return;
        const records = currentRecords();
        const categoryTabs = visibleCategoryTabs();
        const tabs = categoryTabs.map((tab) => {
            const active = STATE.category === tab.value;
            return '<button type="button" class="pm-tab' + (active ? ' pm-tab--active' : '') +
                '" data-pm-category="' + tab.value + '">' + esc(tab.label) + '</button>';
        }).join('');

        // The group switcher — 历史提示词 / 我的收藏. It sits next to the
        // category tabs and uses the same segmented-control look.
        const groupTabs = [
            { value: 'history', label: '历史提示词' },
            { value: 'favorite', label: '我的收藏' },
        ].map((tab) => {
            const active = STATE.group === tab.value;
            return '<button type="button" class="pm-tab' + (active ? ' pm-tab--active' : '') +
                '" data-pm-group="' + tab.value + '">' + esc(tab.label) + '</button>';
        }).join('');

        const rows = records.map((record) => {
            const editing = STATE.editingId === record.id;
            const body_ = editing
                ? '<div class="pm-item__edit">' +
                  '<textarea class="pm-item__textarea" data-pm-draft>' + esc(record.content) + '</textarea>' +
                  '<select class="pm-item__select" data-pm-draft-category>' +
                  CATEGORY_TABS.filter((t) => t.value !== 'all' &&
                    categoryTabs.some((visible) => visible.value === t.value)).map((t) =>
                    '<option value="' + t.value + '"' +
                    (t.value === record.category ? ' selected' : '') + '>' + esc(t.label) + '</option>'
                  ).join('') + '</select>' +
                  '<button type="button" class="pm-btn pm-btn--primary" data-pm-save="' +
                  esc(record.id) + '">保存</button>' +
                  '<button type="button" class="pm-btn" data-pm-cancel>取消</button>' +
                  '</div>'
                : '<span class="pm-item__text" title="' + esc(record.content) + '"' +
                  (STATE.onPick ? ' data-pm-pick="' + esc(record.id) + '"' : '') +
                  '>' + esc(record.content) + '</span>';
            return '<div class="pm-item' + (record.pinned ? ' pm-item--pinned' : '') +
                (record.favorite ? ' pm-item--favorite' : '') + '">' +
                '<span class="pm-item__badge">' +
                (record.pinned
                    ? '<span class="pm-item__pin" title="已置顶">' + icon('pin', 14) + '</span>'
                    : '<span class="pm-item__category">' + esc(categoryLabel(record.category)) + '</span>') +
                '</span>' + body_ +
                '<span class="pm-item__time">' + esc(formatTime(record.createdAt)) + '</span>' +
                '<span class="pm-item__actions">' +
                '<button type="button" class="pm-icon-btn pm-icon-btn--fav' +
                (record.favorite ? ' is-on' : '') + '" data-pm-fav="' + esc(record.id) +
                '" title="' + (record.favorite ? '取消收藏' : '收藏') + '">' +
                icon(record.favorite ? 'star' : 'starOff', 14) + '</button>' +
                '<button type="button" class="pm-icon-btn" data-pm-pin="' + esc(record.id) +
                '" title="' + (record.pinned ? '取消置顶' : '置顶') + '">' +
                icon(record.pinned ? 'pinOff' : 'pin', 14) + '</button>' +
                '<button type="button" class="pm-icon-btn" data-pm-copy="' + esc(record.id) +
                '" title="复制">' + icon('copy', 14) + '</button>' +
                '<button type="button" class="pm-icon-btn" data-pm-edit="' + esc(record.id) +
                '" title="编辑">' + icon('edit', 14) + '</button>' +
                '<button type="button" class="pm-icon-btn pm-icon-btn--danger" data-pm-del="' +
                esc(record.id) + '" title="删除">' + icon('trash', 14) + '</button>' +
                '</span></div>';
        }).join('');

        body.innerHTML =
            '<div class="pm-toolbar">' +
            '<div class="pm-search">' + icon('search', 14) +
            '<input type="search" class="pm-search__input" placeholder="搜索提示词" value="' +
            esc(STATE.keyword) + '" data-pm-search /></div>' +
            '<div class="pm-tabs pm-tabs--group">' + groupTabs + '</div>' +
            (categoryTabs.length > 2
                ? '<div class="pm-tabs">' + tabs + '</div>' : '') +
            '<button type="button" class="pm-btn pm-btn--primary" data-pm-add>' +
            icon('plus', 14) + '新建</button>' +
            '</div>' +
            '<div class="pm-list">' +
            (rows || '<div class="pm-empty">暂无提示词</div>') +
            '</div>' +
            '<div class="pm-footer">' + records.length + ' 条提示词</div>';
    }

    function render() {
        renderBody();
    }

    /**
     * Listen to the prompt store's change events.
     *
     * The window is not the only place the prompts change: the composer
     * writes to the same store every time the user sends a prompt. Without
     * this subscription the window would keep showing the list it had when
     * it was opened, and the user had to close and reopen it to see the
     * new entries.
     */
    function subscribeStoreChanges() {
        const s = store();
        if (!s || STATE._subscribed) return;
        STATE._subscribed = true;

        const repaint = () => {
            // The window may have been closed in the meantime.
            if (!STATE.winbox || !STATE.winbox.window || !STATE.winbox.window.isConnected) return;
            render();
        };

        if (typeof s.onChange === 'function') {
            s.onChange(repaint);
            return;
        }
        const eventName = s.CHANGE_EVENT || 'magpie:prompts-changed';
        document.addEventListener(eventName, repaint);
    }

    /* ── Interactions ───────────────────────────────────────────────── */

    function bind(body) {
        body.addEventListener('click', (event) => {
            // Picking a prompt — only when the caller asked for it.
            //
            // 这条**必须在**其它分支之前 —— 一条提示词正文上可能正好
            // 带着别的 data 属性，而且点正文本来就是「我要这条」。
            const pick = event.target.closest('[data-pm-pick]');
            if (pick && STATE.onPick) {
                const s = store();
                const record = s && s.all().find((r) => r.id === pick.dataset.pmPick);
                if (record) {
                    const handler = STATE.onPick;
                    handler(record.content, record);
                    // 插回去之后给一句轻提示，并**保持窗口打开** ——
                    // 用户往往是连着插好几条。回调本身不负责提示，
                    // 所以这里统一说一句。
                    if (typeof window.showToast === 'function') {
                        window.showToast('已插入提示词');
                    }
                }
                return;
            }
            const cat = event.target.closest('[data-pm-category]');
            if (cat) {
                STATE.category = cat.dataset.pmCategory;
                STATE.editingId = null;
                render();
                return;
            }
            // The group switcher — 历史提示词 / 我的收藏.
            const group = event.target.closest('[data-pm-group]');
            if (group) {
                STATE.group = group.dataset.pmGroup;
                STATE.editingId = null;
                render();
                return;
            }
            // The 「收藏」 star.
            const fav = event.target.closest('[data-pm-fav]');
            if (fav) {
                const s = store();
                if (!s) return;
                const record = s.all().find((r) => r.id === fav.dataset.pmFav);
                if (!record) return;
                s.setFavorite(record.id, !record.favorite)
                    .then(() => render())
                    .catch((err) => reportError('收藏失败', err));
                return;
            }
            const add = event.target.closest('[data-pm-add]');
            if (add) {
                const s = store();
                if (!s) return;
                // The native ``window.prompt`` returns an empty string in
                // this webview, so asking with it would silently do
                // nothing — the prompt would never be created.
                askText('输入新的提示词内容').then((answer) => {
                    const content = answer == null ? '' : String(answer);
                    if (!content.trim()) return;
                    s.add(content.trim(),
                        STATE.category !== 'all'
                            ? STATE.category
                            : (visibleCategoryTabs().filter((t) => t.value !== 'all')
                                .map((t) => t.value)[0] || 'image'))
                        .then((record) => {
                            render();
                            if (record) STATE.editingId = record.id;
                        })
                        .catch((err) => reportError('新增失败', err));
                });
                return;
            }
            const pin = event.target.closest('[data-pm-pin]');
            if (pin) {
                const s = store();
                if (!s) return;
                s.togglePin(pin.dataset.pmPin)
                    .then(() => render())
                    .catch((err) => reportError('操作失败', err));
                return;
            }
            const copy = event.target.closest('[data-pm-copy]');
            if (copy) {
                const s = store();
                const record = s && s.all().find((r) => r.id === copy.dataset.pmCopy);
                if (record && navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(record.content).catch(() => {});
                }
                return;
            }
            const edit = event.target.closest('[data-pm-edit]');
            if (edit) {
                STATE.editingId = edit.dataset.pmEdit;
                render();
                return;
            }
            const cancel = event.target.closest('[data-pm-cancel]');
            if (cancel) {
                STATE.editingId = null;
                render();
                return;
            }
            const save = event.target.closest('[data-pm-save]');
            if (save) {
                const s = store();
                if (!s) return;
                const item = event.target.closest('.pm-item');
                const textarea = item && item.querySelector('[data-pm-draft]');
                const select = item && item.querySelector('[data-pm-draft-category]');
                const content = textarea ? textarea.value.trim() : '';
                if (content) {
                    s.update(save.dataset.pmSave, {
                        content: content,
                        category: select ? select.value : undefined,
                    }).then(() => {
                        STATE.editingId = null;
                        render();
                    }).catch((err) => reportError('保存失败', err));
                    return;
                }
                STATE.editingId = null;
                render();
                return;
            }
            const del = event.target.closest('[data-pm-del]');
            if (del) {
                const s = store();
                if (!s) return;
                s.remove(del.dataset.pmDel)
                    .then(() => render())
                    .catch((err) => reportError('删除失败', err));
            }
        });

        body.addEventListener('input', (event) => {
            const search = event.target.closest('[data-pm-search]');
            if (search) {
                STATE.keyword = search.value;
                renderBody();
                const next = el('pmBody').querySelector('[data-pm-search]');
                if (next) {
                    next.focus();
                    try { next.setSelectionRange(next.value.length, next.value.length); }
                    catch (_e) { /* noop */ }
                }
            }
        });
    }

    /* ── Window ─────────────────────────────────────────────────────── */

    function windowOptions() {
        const compact = window.innerWidth < 1100;
        return {
            title: '我的提示词',
            icon: '',
            width: compact ? '92%' : 860,
            height: compact ? '86%' : 620,
            x: 'center',
            y: 'center',
            noClose: false,
            anim: true,
            frame: true,
            background: '#fff',
            headerBackground: '#fff',
            headerColor: '#111113',
            bodyBackground: '#fff',
            border: 0,
            radius: 18,
            class: 'winbox-settings-window',
        };
    }

    function ensureWindow() {
        let wb = STATE.winbox;
        if (wb && wb.window && wb.window.isConnected) {
            if (wb.hidden) wb.show();
            return wb;
        }
        if (typeof window.WinBox !== 'function') return null;
        wb = new window.WinBox(windowOptions());
        STATE.winbox = wb;
        if (wb.window) wb.window.classList.add('winbox-settings-window');
        wb.addControl({
            index: 0,
            class: 'wb-pm-history',
            html: icon('history', 16),
            click: (event) => {
                event.preventDefault();
                event.stopPropagation();
            },
        });
        const body = document.createElement('div');
        body.className = 'pm-root';
        body.id = 'pmBody';
        const wrapper = document.createElement('div');
        wrapper.className = 'winbox-content-wrapper';
        wrapper.appendChild(body);
        wb.body.textContent = '';
        wb.body.appendChild(wrapper);
        bind(body);
        render();
        return wb;
    }

    function open(options) {
        const opts = options || {};
        // 分类范围跟着这一次 open 走：画布只传 ['image']，页签和
        // 新建时的分类下拉都收窄；不传就是全部分类。
        STATE.categories = Array.isArray(opts.categories) && opts.categories.length
            ? opts.categories.slice()
            : null;
        if (opts.category) STATE.category = opts.category;
        else if (STATE.categories && STATE.category !== 'all' &&
                 STATE.categories.indexOf(STATE.category) < 0) {
            STATE.category = 'all';
        }
        if (opts.group) STATE.group = opts.group;
        // The pick handler travels with this call — see ``STATE.onPick``.
        STATE.onPick = typeof opts.onPick === 'function' ? opts.onPick : null;
        const wb = ensureWindow();
        if (!wb) return null;
        render();
        // The prompts live on the server, so the first list may still be
        // on its way. Repaint once it lands.
        const s = store();
        if (s && s.ready && typeof s.ready.then === 'function') {
            s.ready.then(() => render()).catch(() => {});
        }
        // 提示词随时可能被别人改动 —— 窗口开着的时候也要跟着更新。
        subscribeStoreChanges();
        return wb;
    }

    function close() {
        const wb = STATE.winbox;
        if (wb && wb.window && wb.window.isConnected) wb.close();
    }

    window.MagpiePromptManager = {
        open: open,
        close: close,
        state: STATE,
    };
})(window);
