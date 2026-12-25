/**
 * MagpieSkillPicker — the 「技能」 panel the composer opens.
 *
 * It replaces the old popover: the two footer actions (「全能创作」and
 * 「管理技能」) are now ONE button, and clicking it opens this panel.
 *
 * The layout follows the reference picture:
 *   - a row of category tabs on the top left (「Skill」/「收藏」/「我的」)
 *     and a close button on the top right;
 *   - a two-column grid of picture cards below, each card showing a
 *     cover image, the skill title and a one-line description;
 *   - a 「没有更多了」 hint under the grid when every card is shown.
 *
 * ── 为什么是窗口，不是遮罩弹层 ──────────────────────────────────
 *
 * 它以前是一块铺满全屏的遮罩（``.skp-overlay``）—— 点开它，图库整
 * 个被盖住，只能关掉才能回去。这跟「技能管理」那个窗口的体验完全
 * 不一致：同一个技能库，两个界面，一个是窗口一个是模态。
 *
 * 所以这里跟技能管理一样用 **WinBox**：一个独立窗口，可以拖动、可以
 * 最小化、可以跟图库并排看。窗口的**尺寸是固定的**（跟技能管理一
 * 样的 1080x700），不做自适应 —— 自适应尺寸的窗口每次打开大小都
 * 不一样，用户没法形成肌肉记忆。
 *
 * It is a plain DOM dialog — no framework, no build step, the same
 * shape as ``skill-creator.js``.
 */

(function (window) {
    'use strict';

    const AMP = String.fromCharCode(38);
    const LT = String.fromCharCode(60);
    const GT = String.fromCharCode(62);
    const QUOT = String.fromCharCode(34);

    function esc(value) {
        return String(value == null ? '' : value)
            .split(AMP).join(AMP + 'amp;')
            .split(LT).join(AMP + 'lt;')
            .split(GT).join(AMP + 'gt;')
            .split(QUOT).join(AMP + 'quot;');
    }

    function icon(name, size) {
        const px = size || 14;
        const paths = {
            plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
            search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
            check: '<path d="M20 6 9 17l-5-5"/>',
            star: '<path d="m12 3 2.6 5.6 6.1.8-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.4l6.1-.8z"/>',
            edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>',
            settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
            manage: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
        };
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (paths[name] || '') + '</svg>';
    }

    // The three tabs of the panel. 「我的」is the skills the user made,
    // 「收藏」the starred ones, 「Skill」everything else.
    const TABS = [
        { id: 'all', label: 'Skill' },
        { id: 'favorite', label: '收藏' },
        { id: 'mine', label: '我的' },
    ];

    const STATE = {
        open: false,
        // The active tab.
        tab: 'all',
        // The keyword typed in the search box.
        keyword: '',
        // Every skill the server knows about.
        skills: [],
        // The skills the user picked — the ones the composer sends.
        selected: [],
        // The skill whose Chinese name is being edited **inline** (the
        // title turns into a text field). Empty when nothing is being
        // edited.
        editing: '',
        // What the user has typed into that field so far. It lives here
        // because ``render()`` rebuilds the whole grid -- a re-render
        // (the search box does one on every keystroke) would otherwise
        // wipe the text the user is in the middle of typing.
        editingText: '',
        // The skill the user is starring right now.
        busy: false,
        error: '',
    };

    let overlay = null;
    // The WinBox that hosts the panel. It is the *window* — the panel
    // markup lives inside its body.
    let winbox = null;

    /* ── Data ───────────────────────────────────────────────────────── */

    function store() {
        return window.MagpieSkillStore || null;
    }

    async function loadSkills() {
        const s = store();
        if (!s) return;
        try {
            STATE.skills = await s.list();
        } catch (err) {
            STATE.skills = [];
            STATE.error = err.message || '技能列表读取失败';
        }
    }

    /** The skills the active tab shows, after the search filter. */
    function visibleSkills() {
        let list = STATE.skills || [];
        if (STATE.tab === 'favorite') {
            list = list.filter((skill) => skill.favorite);
        } else if (STATE.tab === 'mine') {
            // 「我的」= 用户自己建的技能。``source`` 是 'manual' 的那些，
            // 也就是没有从别处导入的。
            list = list.filter((skill) => (skill.source || 'manual') === 'manual');
        }
        const keyword = (STATE.keyword || '').trim().toLowerCase();
        if (!keyword) return list;
        return list.filter((skill) =>
            String(skill.name || '').toLowerCase().includes(keyword) ||
            String(skill.displayName || '').toLowerCase().includes(keyword) ||
            String(skill.title || '').toLowerCase().includes(keyword) ||
            String(skill.description || '').toLowerCase().includes(keyword));
    }

    function isSelected(name) {
        return (STATE.selected || []).indexOf(name) >= 0;
    }

    /** The cover image of a skill, or '' when it has none. */
    function skillCover(skill) {
        return (skill && skill.cover) ? skill.cover : '';
    }

    /**
     * The name shown on the card.
     *
     * ``displayName`` is the Chinese name the user set; it wins over the
     * frontmatter title. Without it the title is used, and the English
     * folder name is the last resort.
     */
    function skillLabel(skill) {
        if (!skill) return '';
        return skill.displayName || skill.title || skill.name || '';
    }

    /** The letter tile shown when a skill has no cover. */
    function skillInitial(skill) {
        const label = skillLabel(skill) || '?';
        return String(label).trim().charAt(0) || '?';
    }

    /* ── Rendering ──────────────────────────────────────────────────── */

    function renderTabs() {
        return TABS.map((tab) => {
            const count = tab.id === 'all'
                ? (STATE.skills || []).length
                : (STATE.skills || []).filter((skill) =>
                    tab.id === 'favorite' ? skill.favorite
                        : (skill.source || 'manual') === 'manual').length;
            return '<button type="button" class="skp-tab' +
                (STATE.tab === tab.id ? ' is-active' : '') +
                '" data-skp-tab="' + esc(tab.id) + '">' +
                esc(tab.label) +
                (count ? '<span class="skp-tab__count">' + count + '</span>' : '') +
                '</button>';
        }).join('');
    }

    function renderCard(skill) {
        const cover = skillCover(skill);
        const on = isSelected(skill.name);
        const label = skillLabel(skill);
        // The Chinese name is a **display name** — the folder name stays
        // English (it is a path). So the card shows the Chinese name and
        // keeps the folder name underneath, as the id.
        const showId = skill.name && skill.name !== label;
        // While this card's name is being edited, the title becomes a
        // text field right there — no popup, no extra round trip.
        if (STATE.editing === skill.name) {
            return '<div class="skp-card skp-card--editing' + (on ? ' is-on' : '') +
                '" data-skp-edit="' + esc(skill.name) + '">' +
                '<span class="skp-card__cover">' +
                (cover
                    ? '<img src="' + esc(cover) + '" alt="" />'
                    : '<span class="skp-card__initial">' +
                      esc(skillInitial(skill)) + '</span>') +
                '</span>' +
                '<span class="skp-card__body">' +
                '<input type="text" class="skp-card__input" data-skp-name-input ' +
                'value="' + esc(STATE.editingText) + '" ' +
                'placeholder="中文名" maxlength="64" autocomplete="off" ' +
                'aria-label="技能的中文名" />' +
                '<span class="skp-card__id">/' + esc(skill.name) + '</span>' +
                '<span class="skp-card__editrow">' +
                '<button type="button" class="skp-card__editbtn skp-card__editbtn--ok" ' +
                'data-skp-edit-save>保存</button>' +
                '<button type="button" class="skp-card__editbtn" data-skp-edit-cancel>' +
                '取消</button>' +
                '</span>' +
                '</span>' +
                '</div>';
        }
        return '<button type="button" class="skp-card' + (on ? ' is-on' : '') +
            '" data-skp-pick="' + esc(skill.name) + '">' +
            '<span class="skp-card__cover">' +
            (cover
                ? '<img src="' + esc(cover) + '" alt="" />'
                : '<span class="skp-card__initial">' + esc(skillInitial(skill)) + '</span>') +
            '<span class="skp-card__tick" aria-hidden="true">' +
            (on ? icon('check', 11) : '') +
            '</span>' +
            '<span class="skp-card__star' + (skill.favorite ? ' is-on' : '') +
            '" data-skp-star="' + esc(skill.name) + '" role="button" ' +
            'title="' + (skill.favorite ? '取消收藏' : '收藏这个技能') + '" ' +
            'aria-label="' + (skill.favorite ? '取消收藏' : '收藏这个技能') + '">' +
            icon('star', 12) +
            '</span>' +
            '<span class="skp-card__rename" data-skp-rename="' + esc(skill.name) + '" ' +
            'role="button" title="改成中文名" aria-label="把这个技能改成中文名">' +
            icon('edit', 11) +
            '</span>' +
            '</span>' +
            '<span class="skp-card__body">' +
            '<span class="skp-card__title">' + esc(label || skill.name) + '</span>' +
            (showId
                ? '<span class="skp-card__id">/' + esc(skill.name) + '</span>'
                : '') +
            '<span class="skp-card__desc">' +
            esc(skill.description || '（无描述）') + '</span>' +
            '</span>' +
            '</button>';
    }

    function render() {
        const body = overlay && overlay.querySelector('[data-skp-body]');
        if (!body) return;
        const list = visibleSkills();
        body.innerHTML =
            '<div class="skp-grid">' +
            (list.length
                ? list.map(renderCard).join('')
                : '<div class="skp-empty">' +
                  (STATE.keyword
                      ? '没有匹配的技能'
                      : (STATE.tab === 'favorite'
                          ? '还没有收藏的技能。点卡片右上角的星标可以收藏。'
                          : '还没有技能。点右下角的「创建技能」做一个。')) +
                  '</div>') +
            '</div>' +
            (list.length
                ? '<div class="skp-end">没有更多了</div>'
                : '');
    }

    function renderHead() {
        const overlay_ = overlay;
        if (!overlay_) return;
        const tabs = overlay_.querySelector('[data-skp-tabs]');
        if (tabs) tabs.innerHTML = renderTabs();
        const keyword = overlay_.querySelector('[data-skp-search]');
        if (keyword && keyword.value !== STATE.keyword) keyword.value = STATE.keyword;
    }

    /* ── Actions ────────────────────────────────────────────────────── */

    function toggleSkill(name) {
        const index = (STATE.selected || []).indexOf(name);
        if (index >= 0) {
            STATE.selected = STATE.selected.filter((item) => item !== name);
        } else {
            STATE.selected = STATE.selected.concat([name]);
        }
        // The composer shows a chip for every picked skill, so the panel
        // has to report the new list right away.
        reportSelection();
        render();
    }

    async function toggleFavorite(name) {
        const s = store();
        if (!s) return;
        const current = (STATE.skills || []).find((item) => item.name === name);
        if (!current) return;
        try {
            await s.setFavorite(name, !current.favorite);
        } catch (err) {
            STATE.error = err.message || '收藏失败';
            render();
            return;
        }
        await loadSkills();
        renderHead();
        render();
    }

    /**
     * 「改成中文名」：在卡片标题上**就地**改，不要弹窗。
     *
     * 目录名（``name``）是路径，必须是英文的安全标识 —— 所以这里改的
     * 是**显示名**，只影响界面上那一行字，不动磁盘上的目录。
     *
     * 标题会变成一个输入框，焦点已经在里面了。回车保存，Esc 取消。
     */
    function startRename(name) {
        if (!name) return;
        const current = (STATE.skills || []).find((item) => item.name === name);
        STATE.editing = name;
        // Seed the field with the name the user sees, so they edit what's
        // on screen rather than typing from scratch.
        STATE.editingText = (current && (current.displayName || current.title)) || '';
        render();
        const input = overlay && overlay.querySelector('[data-skp-name-input]');
        if (input) {
            input.focus();
            try { input.setSelectionRange(input.value.length, input.value.length); }
            catch (_e) { /* noop */ }
        }
    }

    function cancelRename() {
        STATE.editing = '';
        STATE.editingText = '';
        render();
    }

    /** 把就地编辑的结果写回服务器。 */
    async function commitRename(name) {
        const s = store();
        if (!s || !name) return;
        const input = overlay && overlay.querySelector('[data-skp-name-input]');
        const text = String(
            input ? input.value : (STATE.editingText || '')).trim();
        STATE.editing = '';
        STATE.editingText = '';
        try {
            await s.setDisplayName(name, text);
        } catch (err) {
            window.MagpieSkillManager?.toast?.(err.message || '改名失败', 'error');
            render();
            return;
        }
        await loadSkills();
        renderHead();
        render();
        if (text) {
            window.MagpieSkillManager?.toast?.('已改成中文名：' + text);
        }
    }

    function reportSelection() {
        if (typeof window.MagpieSkillPicker.onSelect === 'function') {
            window.MagpieSkillPicker.onSelect((STATE.selected || []).slice());
        }
    }

    /**
     * 「创建技能」：在按钮下方弹出「创建技能」的下拉菜单。
     *
     * 菜单挂在**这个按钮**上，所以窗口不能关 —— 关了按钮就没了，
     * 菜单也就失去了锚点。菜单的层级（3200）比窗口（1000）高，
     * 菜单浮在窗口之上。
     */
    function openCreator(event) {
        // The click is delegated to the panel, so ``currentTarget`` is the
        // panel itself. The anchor has to be the **button** that was
        // clicked — that is what the menu hangs off.
        const trigger = (event && event.target && event.target.closest)
            ? event.target.closest('[data-skp-create]')
            : null;
        const anchor = trigger || (event && event.currentTarget) || null;
        const entry = window.MagpieSkillCreateEntry;
        if (entry && typeof entry.open === 'function') {
            // The hook must be set **before** opening. The old code
            // assigned it afterwards, so a skill created fast enough
            // would never refresh the list — the user came here to make
            // one, and they should see the result.
            entry.onCreated = async () => {
                await loadSkills();
                await open({ selected: STATE.selected });
            };
            entry.open(anchor ? { anchor: anchor } : undefined);
            return;
        }
        // The chooser is not on the page -- fall back to the manager,
        // which is where a skill is authored now.
        close();
        const manager = window.MagpieSkillManager;
        if (manager && typeof manager.open === 'function') {
            manager.onCreated = async () => {
                await loadSkills();
                await open({ selected: STATE.selected });
            };
            manager.open({ new: true });
        }
    }

    function openManager() {
        // The manager is a **window** too, so this one stays open — the
        // two sit side by side. Closing this window to open the other
        // one made the user lose their place every time.
        //
        // The list does not need a manual refresh here: the manager
        // writes through the store, and the store broadcasts every
        // write, so ``onLibraryChange`` picks the change up on its own.
        const manager = window.MagpieSkillManager;
        if (manager && typeof manager.open === 'function') {
            manager.open();
        }
    }

    /* ── Shell ──────────────────────────────────────────────────────── */

    /**
     * The window's size.
     *
     * **Fixed**, deliberately. The skill manager uses the same numbers,
     * so the two windows feel like the same thing — and a window that
     * resizes itself to the viewport changes shape every time it is
     * opened, which makes it impossible to muscle-memory.
     */
    const WINDOW_WIDTH = 1080;
    const WINDOW_HEIGHT = 700;

    function windowOptions() {
        return {
            title: '技能',
            icon: '',
            width: WINDOW_WIDTH,
            height: WINDOW_HEIGHT,
            x: 'center',
            y: 'center',
            // The same chrome as the skill manager — see the
            // ``.winbox-skills-window`` rules in skills.css.
            class: 'winbox-skills-window',
            background: '#fff',
            border: 0,
            // WinBox asks synchronously, so the close is handled here and
            // the state is reset afterwards. Returning ``false`` lets the
            // close go through — a truthy value would *cancel* it.
            onclose: () => {
                STATE.open = false;
                winbox = null;
                overlay = null;
                return false;
            },
        };
    }

    /** True while the window is on the page. */
    function isMounted() {
        return !!(winbox && winbox.window && winbox.window.isConnected);
    }

    function build() {
        // A stale panel (the window was closed but the markup survived)
        // would leave the picker with no window to live in, so it is
        // dropped before a new one is built.
        if (overlay) {
            overlay.remove();
            overlay = null;
        }
        const WinBox = window.WinBox;
        if (typeof WinBox !== 'function') return;

        overlay = document.createElement('div');
        overlay.className = 'skp';
        // The window's own title bar already carries the close button, so
        // the panel does not put a second one here — two X buttons in the
        // same corner looked like a mistake.
        overlay.innerHTML =
            '<div class="skp__head">' +
            '<div class="skp__tabs" data-skp-tabs></div>' +
            '<span class="skp__spacer"></span>' +
            '<button type="button" class="skp__iconbtn" data-skp-manage ' +
            'title="管理技能" aria-label="管理技能">' + icon('manage', 15) + '</button>' +
            '</div>' +
            '<div class="skp__searchrow">' +
            '<span class="skp__searchicon">' + icon('search', 13) + '</span>' +
            '<input type="search" class="skp__search" data-skp-search ' +
            'placeholder="搜索 Skill" />' +
            '</div>' +
            '<div class="skp__body" data-skp-body></div>' +
            '<div class="skp__foot">' +
            '<button type="button" class="skp__create" data-skp-create>' +
            icon('plus', 13) + '<span>创建技能</span></button>' +
            '<span class="skp__spacer"></span>' +
            '<button type="button" class="skp__done" data-skp-close>完成</button>' +
            '</div>';

        winbox = new WinBox(windowOptions());
        const wrapper = document.createElement('div');
        wrapper.className = 'winbox-content-wrapper';
        wrapper.appendChild(overlay);
        winbox.body.textContent = '';
        winbox.body.appendChild(wrapper);
        bind(overlay);
        renderHead();
        render();
    }

    function destroy() {
        const wb = winbox;
        const panel = overlay;
        winbox = null;
        overlay = null;
        STATE.open = false;
        // The window takes its markup with it, but the reference is kept
        // so the panel can be pulled out of a DOM that is already gone.
        if (wb && wb.window && wb.window.isConnected) {
            try { wb.close(); } catch (_e) { /* noop */ }
        }
        if (panel && panel.parentNode) panel.remove();
    }

    function close() {
        if (isMounted()) {
            winbox.close();
            return;
        }
        destroy();
    }

    function bind(root) {
        root.addEventListener('click', (event) => {
            const tab = event.target.closest('[data-skp-tab]');
            if (tab) {
                STATE.tab = tab.dataset.skpTab;
                renderHead();
                render();
                return;
            }
            const star = event.target.closest('[data-skp-star]');
            if (star) {
                event.stopPropagation();
                toggleFavorite(star.dataset.skpStar);
                return;
            }
            const rename = event.target.closest('[data-skp-rename]');
            if (rename) {
                // The rename button sits **inside** the card button, so
                // the click must not fall through to 「选中这个技能」。
                event.stopPropagation();
                event.preventDefault();
                startRename(rename.dataset.skpRename);
                return;
            }
            const editSave = event.target.closest('[data-skp-edit-save]');
            if (editSave) {
                event.stopPropagation();
                event.preventDefault();
                commitRename(editSave.closest('[data-skp-edit]').dataset.skpEdit);
                return;
            }
            const editCancel = event.target.closest('[data-skp-edit-cancel]');
            if (editCancel) {
                event.stopPropagation();
                event.preventDefault();
                cancelRename();
                return;
            }
            const pick = event.target.closest('[data-skp-pick]');
            if (pick) {
                toggleSkill(pick.dataset.skpPick);
                return;
            }
            if (event.target.closest('[data-skp-create]')) {
                // The event has to be passed on: the dropdown hangs off
                // the button that was clicked, so it needs that button as
                // its anchor. Without it the menu had nothing to anchor
                // to and simply never opened.
                openCreator(event);
                return;
            }
            if (event.target.closest('[data-skp-manage]')) {
                openManager();
                return;
            }
            if (event.target.closest('[data-skp-close]')) {
                close();
            }
        });

        root.addEventListener('input', (event) => {
            // The inline name field keeps its text in the state -- a
            // re-render would otherwise throw away what the user typed.
            const nameInput = event.target.closest('[data-skp-name-input]');
            if (nameInput) {
                STATE.editingText = nameInput.value;
                return;
            }
            const search = event.target.closest('[data-skp-search]');
            if (!search) return;
            STATE.keyword = search.value;
            render();
        });

        root.addEventListener('keydown', (event) => {
            // While a name is being edited the keys belong to the text
            // field, not to the panel: Enter saves, Esc cancels. Without
            // this, Esc closed the whole panel and Enter did nothing.
            const input = event.target.closest('[data-skp-name-input]');
            if (input) {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    commitRename(input.closest('[data-skp-edit]').dataset.skpEdit);
                    return;
                }
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelRename();
                    return;
                }
                return;
            }
            if (event.key === 'Escape') {
                event.stopPropagation();
                close();
            }
        });
    }

    /**
     * Open the panel.
     *
     * ``options.selected`` seeds the picked skills so the panel opens
     * showing what the composer already has.
     */
    async function open(options) {
        const opts = options || {};
        if (opts.selected) {
            STATE.selected = (opts.selected || []).slice();
        }
        if (opts.tab) STATE.tab = opts.tab;
        STATE.keyword = '';
        STATE.error = '';
        // The window is reused if it is already up — a second window for
        // the same thing would just cover the first one.
        if (isMounted()) {
            if (winbox.hidden) winbox.show();
            // The window has to come to the front, otherwise it stays
            // buried under the skill manager, which is exactly what the
            // user just came back from.
            winbox.focus();
        } else {
            build();
        }
        if (!overlay) return;
        STATE.open = true;
        await loadSkills();
        renderHead();
        render();
    }

    /* ── Staying in sync ─────────────────────────────────────────────── */

    /**
     * The library changed somewhere else — the 技能 window deleted a
     * skill, the composer starred one, a template was installed.
     *
     * The panel is the surface the user is looking at, so it has to
     * reflect the change immediately: a deleted skill must disappear
     * from the list rather than linger until the panel is reopened.
     */
    async function onLibraryChange() {
        if (!STATE.open) return;
        await loadSkills();
        // A skill that was just deleted may still be ticked in the
        // composer's selection. Drop it, otherwise the composer sends a
        // name the server cannot resolve.
        const names = new Set((STATE.skills || []).map((skill) => skill.name));
        const kept = (STATE.selected || []).filter((name) => names.has(name));
        if (kept.length !== (STATE.selected || []).length) {
            STATE.selected = kept;
            reportSelection();
        }
        renderHead();
        render();
    }

    const store_ = store();
    if (store_ && typeof store_.subscribe === 'function') {
        store_.subscribe(onLibraryChange);
    }

    window.MagpieSkillPicker = {
        open: open,
        close: close,
        // The composer replaces this to learn which skills are picked.
        onSelect: null,
        state: STATE,
    };
})(window);
