/**
 * MagpieSkillManager — the 技能管理 window.
 *
 * A skill lives in ``<lib>/skills/<name>/`` with a ``SKILL.md`` at its root.
 * This window is the **only** place a skill is authored: creating and
 * editing are the same screen, the same form and the same save path.
 *
 * ── 为什么是唯一的编辑器 ────────────────────────────────────────────
 *
 * 以前有三套界面各写一遍技能字段（管理窗口 / 9 步创建向导 / 技能面板），
 * 同一件事有三个真相：
 *
 *   - 描述在两处落盘，久了就对不上（文件里的 frontmatter vs 数据库）；
 *   - 「使用场景 / 如何使用 / 输出内容 / 类型 / 封面」只有创建向导写得
 *     进去，管理窗口改不了 —— 等于死数据；
 *   - 改一个字段要改三处，三处慢慢漂移。
 *
 * 现在：
 *
 *   - 字段定义与序列化规则全在 ``skill-model.js``（唯一真相）；
 *   - 创建与编辑共用这里的一套表单，保存路径只有一条；
 *   - 描述 / 场景 / 用法 / 产出 同时写进 SKILL.md 与数据库，两边同步。
 *
 * The window is a plain WinBox + string templates — no build step, no
 * framework, the same shape as ``prompt-manager.js``.
 */

(function (window) {
    'use strict';

    const el = (id) => document.getElementById(id);

    const STATE = {
        // The library, as the server reports it.
        skills: [],
        // The sidebar filters.
        keyword: '',
        kindFilter: '',
        onlyEnabled: false,
        // The skill being edited. Its shape is the one
        // ``MagpieSkillModel.draftFromSkill()`` returns.
        selected: '',
        draft: null,
        // Whether the folder name is still derived from the display name.
        // The user can type a folder name by hand — then it stops being
        // derived, otherwise every keystroke in the display name would
        // overwrite what they typed.
        dirNameAuto: true,
        // The active tab of the editor: basic / usage / files / run.
        tab: 'basic',
        // The file the file editor is showing.
        activeFile: 'SKILL.md',
        dirty: false,
        // The SKILL.md as it was when the draft was loaded. It is the
        // baseline the file editor compares against, so a field is only
        // re-derived from the file when the user really changed it
        // there. Without it, touching the file silently overwrote what
        // the user had just typed into the form.
        baselineSkillMd: '',
        // The caret of the file editor. It survives a re-render, which
        // rebuilds the whole body.
        caret: null,
        // The run panel: { script, args, output, busy }
        run: { script: '', args: '', output: '', busy: false },
        // The 「⋯」 menu is a fixed-position popup — the anchor is
        // remembered so it can be placed under the button.
        menuOpen: false,
        menuAnchor: null,
        winbox: null,
        toast: null,
        // Set while the window is being closed on purpose — the
        // unsaved-changes guard must not stop the second close.
        allowClose: false,
    };

    /* ── Helpers ────────────────────────────────────────────────────── */

    function store() {
        return window.MagpieSkillStore || null;
    }

    function model() {
        return window.MagpieSkillModel || null;
    }

    function prompt() {
        return window.MagpiePrompt || null;
    }

    function icon(name, size) {
        const px = size || 14;
        const paths = {
            plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
            search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
            trash: '<path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
            edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>',
            play: '<polygon points="6 3 20 12 6 21 6 3"/>',
            power: '<path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><path d="M12 2v10"/>',
            sparkles: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z"/>',
            file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
            close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
            check: '<path d="M20 6 9 17l-5-5"/>',
            save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/>',
            star: '<path d="m12 3 2.6 5.6 6.1.8-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.4l6.1-.8z"/>',
            more: '<circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/>',
            folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
            upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/>',
            copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
            download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>',
        };
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (paths[name] || '') + '</svg>';
    }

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

    /**
     * The toast node.
     *
     * It is created on first use instead of sitting in the page markup —
     * the skills window is opened on demand, so the node is usually not
     * there yet, and a missing node used to swallow every message.
     */
    function toastNode() {
        let node = document.getElementById('skToast');
        if (node) return node;
        node = document.createElement('div');
        node.id = 'skToast';
        node.className = 'sk-toast';
        node.style.display = 'none';
        document.body.appendChild(node);
        return node;
    }

    function toast(message, kind) {
        const node = toastNode();
        node.textContent = message || '';
        node.className = 'sk-toast' + (kind ? ' sk-toast--' + kind : '');
        node.style.display = message ? 'block' : 'none';
        if (message) {
            clearTimeout(STATE.toast);
            STATE.toast = setTimeout(() => {
                node.style.display = 'none';
            }, 2600);
        }
    }

    /* ── The draft ──────────────────────────────────────────────────── */

    /** The list entry of the selected skill. */
    function currentSkill() {
        if (!STATE.selected) return null;
        return STATE.skills.find((item) => item.name === STATE.selected) || null;
    }

    /** The skill's name as the user sees it. */
    function draftLabel() {
        if (!STATE.draft) return '';
        return STATE.draft.displayName || STATE.draft.dirName || '';
    }

    /**
 * 这个技能能不能跑脚本。
 *
 * 含可执行脚本的技能要用户显式启用过；纯提示词技能没有代码可跑，
 * 自动放行。跟服务端的判断一致（``skills/runner.py:_is_enabled``）。
 */
    function canRun(item) {
        if (!item) return false;
        return !item.hasScripts || !!item.enabled;
    }

    /** The skills the sidebar shows, after every filter. */
    function filteredSkills() {
        const keyword = (STATE.keyword || '').trim().toLowerCase();
        let list = STATE.skills || [];
        if (STATE.kindFilter) {
            list = list.filter((item) => (item.kind || '通用') === STATE.kindFilter);
        }
        if (STATE.onlyEnabled) {
            list = list.filter((item) => canRun(item));
        }
        if (!keyword) return list;
        return list.filter((item) =>
            String(item.name || '').toLowerCase().includes(keyword) ||
            String(item.displayName || '').toLowerCase().includes(keyword) ||
            String(item.title || '').toLowerCase().includes(keyword) ||
            String(item.description || '').toLowerCase().includes(keyword));
    }

    /** The files of the draft. */
    function draftFiles() {
        return (STATE.draft && STATE.draft.files) || [];
    }

    /** The content of the file the editor is showing. */
    function activeFileContent() {
        const file = draftFiles().find((item) => item.path === STATE.activeFile);
        return file ? file.content : '';
    }

    /** The scripts that can be run. */
    function scriptFiles() {
        return draftFiles().filter((file) => /\.(py|js|mjs|sh)$/i.test(file.path));
    }

    /**
     * Keep ``draft.skillMd`` in sync with the SKILL.md file.
     *
     * The file list and the SKILL.md text are the same thing seen from
     * two sides: the list is the file set, ``skillMd`` is the text of
     * the SKILL.md inside it. They must never drift.
     */
    function syncSkillMd() {
        if (!STATE.draft) return;
        const file = draftFiles().find((item) => item.path === 'SKILL.md');
        if (file) STATE.draft.skillMd = file.content;
    }

    /**
     * Read the description and the usage sections back out of the
     * SKILL.md the user just typed.
     *
     * The form and the file are two views of the same skill, so whoever
     * the user touched last wins. This keeps the form in sync when the
     * file is edited directly.
     *
     * **Only the fields the file actually changed are re-derived.**
     *
     * The naive version overwrote every field from the file on every
     * keystroke — so a description the user had just typed into the
     * 「基本信息」 tab was silently replaced by the (older) one in
     * SKILL.md as soon as they touched the file. The baseline is the
     * SKILL.md as it was loaded; a field is only taken from the file
     * when the file's value for it differs from that baseline, i.e. when
     * the user really changed it there.
     */
    function rederiveFromSkillMd() {
        const m = model();
        if (!m || !STATE.draft) return;
        syncSkillMd();
        const base = m.parseFrontmatter(STATE.baselineSkillMd || '');
        const baseSections = m.parseSections(STATE.baselineSkillMd || '');
        const front = m.parseFrontmatter(STATE.draft.skillMd);
        const sections = m.parseSections(STATE.draft.skillMd);

        // The description: the file wins only when it was changed there.
        if (front.description && front.description !== base.description) {
            STATE.draft.description = front.description;
        }
        ['scenario', 'usage', 'output'].forEach((key) => {
            const value = sections[key] || '';
            const before = baseSections[key] || '';
            if (value !== before) {
                STATE.draft[key] = value;
            }
        });
    }

    /* ── Rendering ──────────────────────────────────────────────────── */

    function renderSidebar() {
        const items = filteredSkills();
        const m = model();
        const kinds = m ? m.KINDS : ['通用'];

        const rows = items.map((item) => {
            const active = item.name === STATE.selected;
            const label = item.displayName || item.title || item.name;
            // The cover and the text are the two halves of the same
            // click target. Both carry the picker attribute; the star and
            // the switch are **siblings** of them, so a click on those
            // never bubbles through a picker element.
            const pick = ' data-sk-pick="' + esc(item.name) + '" role="button"' +
                ' tabindex="0" aria-label="打开技能 ' + esc(label) + '"';
            const cover = item.cover
                ? '<span class="sk-item__cover"' + pick + '><img src="' +
                  esc(item.cover) + '" alt="" /></span>'
                : '<span class="sk-item__cover"' + pick + '>' +
                  '<span class="sk-item__initial">' +
                  esc(m ? m.initial(item) : (item.displayName || item.name || '?')) +
                  '</span></span>';
            const kind = item.kind || '通用';
            return '<div class="sk-item' + (active ? ' is-active' : '') + '">' +
                cover +
                '<span class="sk-item__main"' + pick + '>' +
                '<span class="sk-item__name">' +
                esc(label) + '</span>' +
                '<span class="sk-item__id">/' + esc(item.name) + '</span>' +
                '<span class="sk-item__desc">' +
                esc(item.description || '（无描述）') + '</span>' +
                '<span class="sk-item__tags">' +
                '<span class="sk-tag">' + esc(kind) + '</span>' +
                '<span class="sk-item__files">' + (item.fileCount || 0) + ' 个文件</span>' +
                '</span>' +
                '</span>' +
                '<span class="sk-item__side">' +
                '<button type="button" class="sk-star' +
                (item.favorite ? ' is-on' : '') + '" data-sk-star="' +
                esc(item.name) + '" title="' +
                (item.favorite ? '取消收藏' : '收藏') + '" aria-label="收藏">' +
                icon('star', 12) + '</button>' +
                // 只有含可执行脚本的技能才需要「启用」—— 纯提示词技能
                // 没有代码可跑，那道闸自动放行。没有脚本却摆一个开关
                // 在那里，用户只会觉得它是坏的。
                (item.hasScripts
                    ? '<button type="button" class="sk-switch' +
                      (item.enabled ? ' is-on' : '') + '" data-sk-toggle="' +
                      esc(item.name) + '" role="switch" aria-checked="' +
                      (item.enabled ? 'true' : 'false') + '" title="' +
                      (item.enabled ? '停用这个技能' : '启用这个技能') + '" ' +
                      'aria-label="启用或停用">' +
                      '<span class="sk-switch__knob"></span>' +
                      '</button>'
                    : '') +
                '</span>' +
                '</div>';
        }).join('');

        // The kind filter is a row of chips — one click, no dropdown.
        const kindChips = ['<button type="button" class="sk-filter__chip' +
            (STATE.kindFilter ? '' : ' is-active') +
            '" data-sk-kind="">全部</button>']
            .concat(kinds.map((kind) =>
                '<button type="button" class="sk-filter__chip' +
                (STATE.kindFilter === kind ? ' is-active' : '') +
                '" data-sk-kind="' + esc(kind) + '">' + esc(kind) + '</button>'))
            .join('');

        return '<div class="sk-side">' +
            '<div class="sk-side__tools">' +
            '<div class="sk-search">' + icon('search', 14) +
            '<input type="search" class="sk-search__input" placeholder="搜索技能" value="' +
            esc(STATE.keyword) + '" data-sk-search /></div>' +
            '<div class="sk-filter">' + kindChips +
            '<button type="button" class="sk-filter__toggle' +
            (STATE.onlyEnabled ? ' is-active' : '') + '" data-sk-onlyenabled>' +
            '只看已启用</button>' +
            '</div>' +
            '</div>' +
            '<div class="sk-side__list">' +
            (rows || '<div class="sk-empty">' +
                (STATE.keyword || STATE.kindFilter || STATE.onlyEnabled
                    ? '没有匹配的技能'
                    : '还没有技能。点下面的「新建技能」做一个。') +
                '</div>') +
            '</div>' +
            '<div class="sk-side__foot">' +
            '<button type="button" class="sk-btn sk-btn--primary sk-btn--wide" ' +
            'data-sk-new>' + icon('plus', 14) + '新建技能</button>' +
            '<button type="button" class="sk-btn" data-sk-import>' +
            icon('folder', 14) + '导入</button>' +
            // 「导出」是「导入」的另一半 —— 没有它，技能写得再好也带不走。
            '<button type="button" class="sk-btn" data-sk-export>' +
            icon('download', 14) + '导出</button>' +
            '</div>' +
            '</div>';
    }

    function renderHead() {
        if (!STATE.draft) {
            return '<div class="sk-head sk-head--empty">' +
                '<span class="sk-head__title">' +
                '<span class="sk-head__name">技能管理</span>' +
                '</span></div>';
        }
        const meta = currentSkill();
        const enabled = !!(meta && meta.enabled);
        // 只有含可执行脚本的技能才显示这个开关。纯提示词技能没有代码
        // 可跑，启停它没有任何区别 —— 摆出来只是噪音。
        //
        // 未保存的新技能还没有磁盘目录，所以脚本只能看草稿里的文件。
        const hasScripts = !!(meta && meta.hasScripts) ||
            scriptFiles().length > 0;
        const isNew = !STATE.selected;
        const dirty = STATE.dirty
            ? '<span class="sk-head__dirty">未保存</span>'
            : '';
        return '<div class="sk-head">' +
            '<span class="sk-head__title">' +
            '<span class="sk-head__name">' +
            esc(draftLabel() || '（未命名技能）') + '</span>' +
            '<span class="sk-head__id' + (isNew ? ' sk-head__id--new' : '') +
            '">/' + esc(STATE.draft.dirName || '目录名待定') + '</span>' +
            dirty +
            '</span>' +
            '<span class="sk-head__actions">' +
            (isNew || !hasScripts ? '' :
                '<button type="button" class="sk-switch sk-switch--lg' +
                (enabled ? ' is-on' : '') + '" data-sk-toggle="' +
                esc(STATE.selected) + '" role="switch" aria-checked="' +
                (enabled ? 'true' : 'false') + '" title="' +
                (enabled ? '停用这个技能' : '启用这个技能') + '">' +
                '<span class="sk-switch__knob"></span></button>') +
            '<button type="button" class="sk-btn sk-btn--primary' +
            (STATE.dirty ? ' is-dirty' : '') + '" data-sk-save>' +
            icon('save', 14) + (STATE.dirty ? '保存' : '已保存') + '</button>' +
            '<button type="button" class="sk-btn sk-btn--icon" data-sk-menu ' +
            'title="更多" aria-label="更多">' + icon('more', 15) + '</button>' +
            '</span>' +
            '</div>';
    }

    function renderTabs() {
        // Without a draft there is nothing to switch between — the tab
        // bar used to stay on screen anyway, so clicking a tab did
        // nothing at all and only looked broken.
        if (!STATE.draft) return '';
        const m = model();
        const groups = m ? m.GROUPS : [
            { id: 'basic', label: '基本信息' },
            { id: 'usage', label: '使用说明' },
            { id: 'files', label: '文件' },
            { id: 'run', label: '试运行' },
        ];
        return '<div class="sk-tabs">' + groups.map((group) =>
            '<button type="button" class="sk-tab' +
            (STATE.tab === group.id ? ' is-active' : '') +
            '" data-sk-tab="' + esc(group.id) + '">' + esc(group.label) +
            '</button>').join('') + '</div>';
    }

    function renderPanel() {
        if (!STATE.draft) {
            return '<div class="sk-editor__body sk-editor--empty">' +
                '<div class="sk-emptybox">' +
                '<p class="sk-emptybox__title">还没有打开技能</p>' +
                '<p class="sk-emptybox__text">' +
                '技能是「SKILL.md + 脚本」的目录，放在图库目录的 skills/ 下。' +
                '对话助手会看到技能索引，需要时读取对应的 SKILL.md。</p>' +
                '<div class="sk-emptybox__actions">' +
                '<button type="button" class="sk-btn sk-btn--primary" data-sk-new>' +
                icon('plus', 14) + '新建技能</button>' +
                '</div></div></div>';
        }
        if (STATE.tab === 'basic') return renderBasic();
        if (STATE.tab === 'usage') return renderUsage();
        if (STATE.tab === 'files') return renderFiles();
        return renderRun();
    }

    function renderBasic() {
        const m = model();
        const kinds = m ? m.KINDS : ['通用'];
        const draft = STATE.draft;
        const isNew = !STATE.selected;
        const cover = draft.cover
            ? '<div class="sk-cover__preview"><img src="' + esc(draft.cover) +
              '" alt="" /></div>'
            : '<div class="sk-cover__preview">' + icon('file', 20) + '</div>';

        return '<div class="sk-editor__body"><div class="sk-form">' +
            '<div class="sk-field">' +
            '<label class="sk-field__label" for="skDisplayName">中文名</label>' +
            '<input type="text" id="skDisplayName" class="sk-input sk-input--display" ' +
            'data-sk-displayname value="' + esc(draft.displayName || '') + '" ' +
            'placeholder="例如：批量重命名" autocomplete="off" />' +
            '<p class="sk-field__hint">技能列表里显示的名字，可以写中文。</p>' +
            '</div>' +
            '<div class="sk-field">' +
            '<label class="sk-field__label" for="skDirName">目录名</label>' +
            '<input type="text" id="skDirName" class="sk-input sk-input--name" ' +
            'data-sk-name value="' + esc(draft.dirName || '') + '" ' +
            'placeholder="batch-rename" autocomplete="off" />' +
            '<p class="sk-field__hint">' +
            (isNew
                ? '磁盘上的目录名。留空的话会用中文名自动生成一个。'
                : '磁盘上的目录名。改了会重命名磁盘上的目录。') +
            '</p>' +
            '</div>' +
            '<div class="sk-field">' +
            '<label class="sk-field__label" for="skDesc">一句话描述</label>' +
            '<input type="text" id="skDesc" class="sk-input" ' +
            'data-sk-desc value="' + esc(draft.description || '') + '" ' +
            'placeholder="一句话描述这个技能做什么" autocomplete="off" />' +
            '<p class="sk-field__hint">会出现在技能列表里，也是模型判断要不要用这个技能的依据。</p>' +
            '</div>' +
            '<div class="sk-field">' +
            '<span class="sk-field__label">类型</span>' +
            '<div class="sk-chips">' +
            kinds.map((kind) =>
                '<button type="button" class="sk-chip' +
                ((draft.kind || '通用') === kind ? ' is-active' : '') +
                '" data-sk-kindchip="' + esc(kind) + '">' + esc(kind) + '</button>').join('') +
            '</div>' +
            '<p class="sk-field__hint">只影响技能在列表里的归类，不影响它能做什么。</p>' +
            '</div>' +
            '<div class="sk-field">' +
            '<span class="sk-field__label">封面</span>' +
            '<div class="sk-cover">' + cover +
            '<div class="sk-cover__body">' +
            '<div class="sk-field__hint">显示在技能卡片上的图片。不传就用技能名的首字。</div>' +
            '<button type="button" class="sk-btn" data-sk-cover>' +
            icon('upload', 13) + (draft.cover ? '更换' : '选择图片') + '</button>' +
            (draft.cover
                ? '<button type="button" class="sk-btn" data-sk-coverclear>' +
                  '移除</button>'
                : '') +
            '</div>' +
            '<input type="file" accept="image/*" hidden data-sk-coverinput />' +
            '</div>' +
            '</div>' +
            '</div></div>';
    }

    function renderUsage() {
        const draft = STATE.draft;
        return '<div class="sk-editor__body"><div class="sk-form">' +
            '<p class="sk-note">这三段会写进 SKILL.md 的对应章节，' +
            '也会存进数据库供列表展示。</p>' +
            '<div class="sk-field">' +
            '<label class="sk-field__label" for="skScenario">使用场景</label>' +
            '<textarea id="skScenario" class="sk-textarea" data-sk-scenario ' +
            'placeholder="用户什么时候会需要这个技能">' +
            esc(draft.scenario || '') + '</textarea>' +
            '</div>' +
            '<div class="sk-field">' +
            '<label class="sk-field__label" for="skUsage">如何使用</label>' +
            '<textarea id="skUsage" class="sk-textarea" data-sk-usage ' +
            'placeholder="用户要提供什么信息">' +
            esc(draft.usage || '') + '</textarea>' +
            '</div>' +
            '<div class="sk-field">' +
            '<label class="sk-field__label" for="skOutput">输出内容</label>' +
            '<textarea id="skOutput" class="sk-textarea" data-sk-output ' +
            'placeholder="产物是什么">' +
            esc(draft.output || '') + '</textarea>' +
            '</div>' +
            '</div></div>';
    }

    function renderFiles() {
        const files = draftFiles();
        const list = files.map((file) =>
            '<div class="sk-file-row">' +
            '<button type="button" class="sk-file' +
            (file.path === STATE.activeFile ? ' is-active' : '') +
            '" data-sk-file="' + esc(file.path) + '">' +
            '<span class="sk-file__icon">' + icon('file', 12) + '</span>' +
            '<span class="sk-file__label">' + esc(file.path) + '</span>' +
            '</button>' +
            (file.path === 'SKILL.md' ? '' :
                '<button type="button" class="sk-files__add" data-sk-delfile="' +
                esc(file.path) + '" title="删除这个文件" aria-label="删除文件">' +
                icon('close', 11) + '</button>') +
            '</div>').join('');

        return '<div class="sk-editor__body"><div class="sk-files">' +
            '<div class="sk-files__list">' +
            '<div class="sk-files__head"><span>目录</span>' +
            '<button type="button" class="sk-files__add" data-sk-addfile ' +
            'title="添加文件" aria-label="添加文件">' + icon('plus', 12) + '</button>' +
            '</div>' +
            list +
            '</div>' +
            '<div class="sk-files__editor">' +
            '<div class="sk-files__bar">' +
            '<span class="sk-files__name">' + esc(STATE.activeFile) + '</span>' +
            '<span class="sk-files__hint">这个文件会原样写进技能目录</span>' +
            '</div>' +
            '<textarea class="sk-code" data-sk-content spellcheck="false">' +
            esc(activeFileContent()) + '</textarea>' +
            '</div>' +
            '</div></div>';
    }

    function renderRun() {
        const scripts = scriptFiles();
        const meta = currentSkill();
        // 能不能跑，取决于**磁盘上**这个技能有没有脚本：有脚本就要
        // 用户启用过，没有脚本就无所谓。``meta.hasScripts`` 是服务端
        // 扫目录得出的，比草稿里的文件列表更准 —— 草稿可能还没存盘。
        const hasScripts = !!(meta && meta.hasScripts);
        const enabled = !hasScripts || !!(meta && meta.enabled);
        const options = scripts.map((file) =>
            '<option value="' + esc(file.path) + '"' +
            (file.path === STATE.run.script ? ' selected' : '') + '>' +
            esc(file.path) + '</option>').join('');

        const blocked = !enabled
            ? '<p class="sk-note sk-note--warn">这个技能含可执行脚本，' +
              '还没启用 —— 看过脚本之后打开右上角的开关，才能试运行。</p>'
            : '';

        return '<div class="sk-editor__body">' +
            (scripts.length
                ? '<div class="sk-run">' + blocked +
                  '<div class="sk-run__controls">' +
                  '<select class="sk-select" data-sk-runscript">' + options + '</select>' +
                  '<input type="text" class="sk-input" data-sk-runargs value="' +
                  esc(STATE.run.args) + '" placeholder="参数（可选）" />' +
                  '<button type="button" class="sk-btn sk-btn--primary" data-sk-runexec' +
                  (STATE.run.busy || !enabled ? ' disabled' : '') + '>' +
                  (STATE.run.busy ? '运行中…' : '运行') + '</button>' +
                  '</div>' +
                  '<pre class="sk-run__output">' +
                  esc(STATE.run.output || '（还没有运行过）') + '</pre>' +
                  '</div>'
                : '<div class="sk-empty">这个技能里没有可执行的脚本。' +
                  '在「文件」里加一个 .py 或 .js 文件。</div>') +
            '</div>';
    }

    function render() {
        const body = el('skBody');
        if (!body) return;
        body.innerHTML = renderSidebar() +
            '<div class="sk-editor">' +
            renderHead() +
            renderTabs() +
            '<div class="sk-stage">' +
            renderPanel() +
            '</div>' +
            '</div>';
        // The code textarea is recreated on every render, so the caret has
        // to be restored by hand after the re-render.
        const textarea = body.querySelector('[data-sk-content]');
        if (textarea && STATE.caret) {
            textarea.focus();
            try {
                textarea.setSelectionRange(STATE.caret.start, STATE.caret.end);
            } catch (_e) { /* noop */ }
        }
        placeMenu();
    }

    /* ── The 「⋯」 menu ─────────────────────────────────────────────── */

    /**
     * The menu is a fixed-position popup that lives in ``<body>`` — it
     * has to escape the window's ``overflow: hidden``.
     */
    function ensureMenu() {
        let node = document.getElementById('skMoreMenu');
        if (node) return node;
        node = document.createElement('div');
        node.id = 'skMoreMenu';
        node.className = 'sk-more';
        node.style.display = 'none';
        document.body.appendChild(node);
        return node;
    }

    function renderMenu() {
        const isNew = !STATE.selected;
        const node = ensureMenu();
        node.innerHTML =
            (isNew ? '' :
                '<button type="button" class="sk-more__item" data-sk-copydir>' +
                icon('copy', 13) + '复制目录名</button>') +
            (isNew ? '' :
                '<button type="button" class="sk-more__item" data-sk-rename>' +
                icon('edit', 13) + '重命名目录</button>') +
            '<button type="button" class="sk-more__item sk-more__item--danger" ' +
            'data-sk-del>' + icon('trash', 13) + '删除技能</button>';
    }

    function placeMenu() {
        const node = document.getElementById('skMoreMenu');
        if (!node) return;
        if (!STATE.menuOpen || !STATE.menuAnchor ||
            !STATE.menuAnchor.isConnected) {
            node.style.display = 'none';
            return;
        }
        const rect = STATE.menuAnchor.getBoundingClientRect();
        const width = node.offsetWidth || 160;
        const height = node.offsetHeight || 120;
        const margin = 8;
        let left = rect.right - width;
        left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
        let top = rect.bottom + 6;
        if (top + height > window.innerHeight - margin) {
            const above = rect.top - 6 - height;
            top = above >= margin ? above : Math.max(margin, window.innerHeight - height - margin);
        }
        node.style.left = Math.round(left) + 'px';
        node.style.top = Math.round(top) + 'px';
        node.style.display = 'block';
    }

    function closeMenu() {
        STATE.menuOpen = false;
        STATE.menuAnchor = null;
        const node = document.getElementById('skMoreMenu');
        if (node) node.style.display = 'none';
    }

    /* ── Data ───────────────────────────────────────────────────────── */

    async function loadSkills() {
        const s = store();
        if (!s) return;
        try {
            STATE.skills = await s.list();
        } catch (err) {
            STATE.skills = [];
            toast(err.message, 'error');
        }
    }

    /**
     * Ask before throwing the draft away.
     *
     * The native ``window.confirm`` is unusable in this webview — it can
     * hang forever and never show. ``skill-prompt.js`` provides a real
     * DOM dialog, so every destructive question goes through it.
     */
    async function confirmDiscard(action) {
        if (!STATE.dirty) return true;
        const p = prompt();
        if (!p) return true;
        const ok = await p.confirm('当前技能有未保存的修改',
            {
                body: action + '会丢弃这些修改。继续？',
                okText: '丢弃修改',
                cancelText: '再想想',
                danger: true,
            });
        return !!ok;
    }

    async function selectSkill(name, options) {
        const s = store();
        if (!s) return;
        const force = !!(options && options.force);
        if (!force && name === STATE.selected && STATE.draft) {
            render();
            return;
        }
        if (!(await confirmDiscard('切换技能'))) return;
        try {
            const skill = await s.get(name);
            if (!skill) return;
            const meta = STATE.skills.find((item) => item.name === name) || {};
            const m = model();
            const draft = m
                ? m.draftFromSkill(meta, skill.files || [])
                : legacyDraft(meta, skill);
            STATE.selected = name;
            STATE.draft = draft;
            STATE.dirNameAuto = false;
            STATE.activeFile = draft.files.some((f) => f.path === 'SKILL.md')
                ? 'SKILL.md'
                : (draft.files[0] || {}).path || '';
            // The SKILL.md as it was loaded — the baseline the file
            // editor compares against.
            STATE.baselineSkillMd = draft.skillMd || '';
            STATE.dirty = false;
            STATE.caret = null;
            STATE.run = { script: '', args: '', output: '', busy: false };
            closeMenu();
            render();
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    /** Fallback draft — only used when ``skill-model.js`` is missing. */
    function legacyDraft(meta, skill) {
        const files = (skill.files || []).map((file) => ({
            path: file.path,
            content: file.content || '',
        }));
        return {
            displayName: meta.displayName || '',
            dirName: meta.name || '',
            description: meta.description || '',
            kind: meta.kind || '通用',
            cover: meta.cover || '',
            scenario: meta.scenario || '',
            usage: meta.usage || '',
            output: meta.output || '',
            skillMd: (files.find((f) => f.path === 'SKILL.md') || {}).content || '',
            files: files,
        };
    }

    async function newSkill() {
        if (!(await confirmDiscard('新建技能'))) return;
        const m = model();
        const draft = m ? m.emptyDraft() : {
            displayName: '', dirName: '', description: '', kind: '通用',
            cover: '', scenario: '', usage: '', output: '',
            skillMd: '', files: [{ path: 'SKILL.md', content: '' }],
        };
        STATE.selected = '';
        STATE.draft = draft;
        STATE.dirNameAuto = true;
        STATE.activeFile = 'SKILL.md';
        STATE.baselineSkillMd = draft.skillMd || '';
        STATE.dirty = false;
        STATE.caret = null;
        STATE.tab = 'basic';
        STATE.run = { script: '', args: '', output: '', busy: false };
        closeMenu();
        render();
        const input = el('skBody').querySelector('[data-sk-displayname]');
        if (input) input.focus();
    }

    /**
     * 打开「导出技能」对话框。
     *
     * 正在看的那个技能会**默认勾上** —— 用户从哪儿点的「导出」，导出
     * 的就该是那个。
     */
    function openExport() {
        const exporter = window.MagpieSkillExport;
        if (!exporter || typeof exporter.open !== 'function') {
            toast('导出功能还没加载。', 'error');
            return;
        }
        closeMenu();
        exporter.open({ name: STATE.selected || '' });
    }

    /**
     * Save the draft.
     *
     * One save writes everything: the SKILL.md (frontmatter + the three
     * usage sections) and the metadata. There is no second place where
     * the description or the usage sections live, so they cannot drift
     * apart.
     */
    async function saveDraft() {
        const s = store();
        const m = model();
        if (!s || !STATE.draft) return;

        const displayName = (STATE.draft.displayName || '').trim();
        const description = (STATE.draft.description || '').trim();
        if (!displayName && !STATE.draft.dirName) {
            toast('给技能起个名字 —— 中文名或目录名至少填一个。', 'error');
            STATE.tab = 'basic';
            render();
            return;
        }

        // The folder name. It is a path, so it has to stay an English
        // safe identifier. When the user did not type one, it is derived
        // from the display name.
        let dirName = (STATE.draft.dirName || '').trim();
        if (!dirName) {
            dirName = m ? m.slugify(displayName) : '';
            if (!dirName) dirName = 'skill-' + Date.now().toString(36);
        }
        if (m && !m.isValidDirName(dirName)) {
            toast('目录名只能用英文、数字、下划线和连字符。', 'error');
            STATE.tab = 'basic';
            render();
            return;
        }

        // The metadata. ``complete=true`` sends every key — including the
        // empty ones — because the server reads 「键缺失」 as 「别动它」,
        // so clearing a field has to be explicit.
        const meta = m
            ? m.draftToMeta(STATE.draft, true)
            : {
                display_name: displayName,
                scenario: STATE.draft.scenario || '',
                usage: STATE.draft.usage || '',
                output: STATE.draft.output || '',
                kind: STATE.draft.kind || '',
            };

        // The files. The SKILL.md is **rebuilt** from the draft, so the
        // frontmatter and the usage sections always match the form.
        syncSkillMd();
        const files = m
            ? m.draftToFiles(STATE.draft, true)
            : draftFiles().map((file) => ({
                path: file.path,
                // Without the model there is no builder, so the SKILL.md
                // is written as it stands in the editor.
                content: file.content,
            }));

        try {
            saving = true;
            if (STATE.selected) {
                let renamed = false;
                if (dirName !== STATE.selected) {
                    const p = prompt();
                    const ok = !p || await p.confirm('重命名技能目录',
                        {
                            body: '磁盘上的目录 ' + STATE.selected +
                                ' 会改成 ' + dirName + '。继续？',
                            okText: '重命名',
                            cancelText: '取消',
                        });
                    if (!ok) { saving = false; return; }
                    await s.rename(STATE.selected, dirName);
                    renamed = true;
                    STATE.selected = dirName;
                }
                await s.update(dirName, {
                    description: description,
                    files: files,
                    meta: meta,
                });
                toast(renamed
                    ? '技能已保存，目录名改成了 ' + dirName + '。'
                    : '技能已保存。');
            } else {
                const taken = (STATE.skills || []).map((item) => item.name);
                const finalName = m ? m.uniqueName(dirName, taken) : dirName;
                await s.create({
                    name: finalName,
                    description: description,
                    files: files,
                    enabled: false,
                    meta: meta,
                });
                STATE.selected = finalName;
                toast('技能已创建。它还没有启用 —— 看过脚本后再启用。');
                // A new skill has to show up in the other surfaces (the
                // 技能 panel, the composer's list) without a reload.
                if (typeof window.MagpieSkillManager.onCreated === 'function') {
                    window.MagpieSkillManager.onCreated(finalName);
                }
            }
            STATE.draft.dirName = STATE.selected;
            STATE.draft.displayName = displayName;
            STATE.dirty = false;
            await loadSkills();
            // Read the saved skill back so the editor shows exactly what
            // is on disk now. ``force`` is needed: without it the
            // already-selected skill is skipped and the editor keeps
            // showing the pre-save draft.
            await selectSkill(STATE.selected, { force: true });
        } catch (err) {
            // The rename may have gone through before the write failed,
            // so reload the list — otherwise the sidebar would still show
            // the old name.
            await loadSkills();
            render();
            toast(err.message, 'error');
        } finally {
            saving = false;
        }
    }

    async function toggleEnabled(name) {
        const s = store();
        const meta = (STATE.skills || []).find((item) => item.name === name);
        if (!s || !meta) return;
        try {
            await s.setEnabled(name, !meta.enabled);
            await loadSkills();
            render();
            toast(meta.enabled
                ? '技能已停用 —— 它的脚本不能再运行。'
                : '技能已启用 —— 它的脚本会在这台机器上运行，请确认你看过脚本内容。');        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function toggleFavorite(name) {
        const s = store();
        const meta = (STATE.skills || []).find((item) => item.name === name);
        if (!s || !meta) return;
        try {
            await s.setFavorite(name, !meta.favorite);
            await loadSkills();
            render();
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function deleteSkill() {
        const s = store();
        const meta = currentSkill();
        if (!s || !meta) return;
        closeMenu();
        const p = prompt();
        const ok = !p || await p.confirm('删除技能「' + meta.name + '」？',
            {
                body: '目录里的所有文件都会被删掉，这一步不能撤销。',
                okText: '删除',
                cancelText: '取消',
                danger: true,
            });
        if (!ok) return;
        try {
            await s.remove(meta.name);
            STATE.selected = '';
            STATE.draft = null;
            STATE.dirty = false;
            await loadSkills();
            render();
            toast('技能已删除。');
        } catch (err) {
            toast(err.message, 'error');
        }
    }

    async function renameDir() {
        closeMenu();
        if (!STATE.draft) return;
        const p = prompt();
        if (!p) return;
        const next = await p.ask('新的目录名',
            STATE.draft.dirName || '', 'batch-rename');
        if (next == null) return;
        const name = String(next).trim();
        if (!name) return;
        const m = model();
        if (m && !m.isValidDirName(name)) {
            toast('目录名只能用英文、数字、下划线和连字符。', 'error');
            return;
        }
        STATE.draft.dirName = name;
        STATE.dirNameAuto = false;
        STATE.dirty = true;
        render();
    }

    async function copyDirName() {
        closeMenu();
        const name = STATE.draft ? STATE.draft.dirName : '';
        if (!name) return;
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(name);
                toast('目录名已复制：' + name);
                return;
            }
        } catch (_err) { /* fall through */ }
        toast('目录名：' + name);
    }

    async function runScript() {
        const s = store();
        if (!s || !STATE.selected) return;
        const scripts = scriptFiles();
        if (!scripts.length) {
            toast('这个技能没有可执行的脚本。', 'error');
            return;
        }
        if (!STATE.run.script) STATE.run.script = scripts[0].path;
        STATE.run.busy = true;
        STATE.run.output = '运行中…';
        render();
        try {
            const result = await s.run(STATE.selected, STATE.run.script, STATE.run.args);
            STATE.run.busy = false;
            const parts = [];
            if (result.stdout) parts.push(result.stdout);
            if (result.stderr) parts.push(result.stderr);
            if (!parts.length) parts.push('（没有输出）');
            STATE.run.output = '退出码 ' + result.exitCode + '\n' + parts.join('\n');
        } catch (err) {
            STATE.run.busy = false;
            STATE.run.output = '执行失败：' + err.message;
        }
        render();
    }

    async function addFile() {
        if (!STATE.draft) return;
        const p = prompt();
        if (!p) return;
        const name = await p.ask('文件名（相对技能目录）', 'helper.py',
            'helper.py');
        if (name == null) return;
        const path = String(name).trim();
        if (!path) return;
        if (draftFiles().some((file) => file.path === path)) {
            toast('这个文件已经存在了。', 'error');
            return;
        }
        STATE.draft.files.push({ path: path, content: '' });
        STATE.activeFile = path;
        STATE.dirty = true;
        render();
    }

    async function deleteFile(path) {
        if (!STATE.draft) return;
        if (path === 'SKILL.md') {
            toast('SKILL.md 是必需的，不能删。', 'error');
            return;
        }
        const p = prompt();
        const ok = !p || await p.confirm('删除文件「' + path + '」？',
            {
                body: '保存后这个文件会从技能目录里消失。',
                okText: '删除',
                cancelText: '取消',
                danger: true,
            });
        if (!ok) return;
        STATE.draft.files = draftFiles().filter((file) => file.path !== path);
        if (STATE.activeFile === path) STATE.activeFile = 'SKILL.md';
        STATE.dirty = true;
        render();
    }

    /* ── Interactions ───────────────────────────────────────────────── */

    function bind(body) {
        body.addEventListener('click', (event) => {
            const pick = event.target.closest('[data-sk-pick]');
            if (pick) {
                selectSkill(pick.dataset.skPick);
                return;
            }
            const star = event.target.closest('[data-sk-star]');
            if (star) {
                event.stopPropagation();
                toggleFavorite(star.dataset.skStar);
                return;
            }
            const toggle = event.target.closest('[data-sk-toggle]');
            if (toggle) {
                event.stopPropagation();
                toggleEnabled(toggle.dataset.skToggle);
                return;
            }
            const file = event.target.closest('[data-sk-file]');
            if (file) {
                STATE.activeFile = file.dataset.skFile;
                STATE.caret = null;
                render();
                return;
            }
            const delfile = event.target.closest('[data-sk-delfile]');
            if (delfile) {
                event.stopPropagation();
                deleteFile(delfile.dataset.skDelfile);
                return;
            }
            const tab = event.target.closest('[data-sk-tab]');
            if (tab) {
                STATE.tab = tab.dataset.skTab;
                render();
                return;
            }
            const chip = event.target.closest('[data-sk-kindchip]');
            if (chip) {
                STATE.draft.kind = chip.dataset.skKindchip;
                STATE.dirty = true;
                render();
                return;
            }
            const filter = event.target.closest('[data-sk-kind]');
            if (filter) {
                STATE.kindFilter = filter.dataset.skKind || '';
                render();
                return;
            }
            if (event.target.closest('[data-sk-new]')) { newSkill(); return; }
            if (event.target.closest('[data-sk-import]')) {
                const creator = window.MagpieSkillCreator;
                if (creator && typeof creator.open === 'function') {
                    creator.open({ import: true });
                } else {
                    toast('导入功能还没加载。', 'error');
                }
                return;
            }
            if (event.target.closest('[data-sk-export]')) {
                openExport();
                return;
            }
            if (event.target.closest('[data-sk-save]')) { saveDraft(); return; }
            if (event.target.closest('[data-sk-addfile]')) { addFile(); return; }
            if (event.target.closest('[data-sk-runexec]')) { runScript(); return; }
            if (event.target.closest('[data-sk-onlyenabled]')) {
                STATE.onlyEnabled = !STATE.onlyEnabled;
                render();
                return;
            }
            if (event.target.closest('[data-sk-cover]')) {
                const input = body.querySelector('[data-sk-coverinput]');
                if (input) input.click();
                return;
            }
            if (event.target.closest('[data-sk-coverclear]')) {
                STATE.draft.cover = '';
                STATE.dirty = true;
                render();
                return;
            }
            if (event.target.closest('[data-sk-menu]')) {
                const anchor = event.target.closest('[data-sk-menu]');
                if (STATE.menuOpen) {
                    closeMenu();
                    render();
                    return;
                }
                STATE.menuOpen = true;
                STATE.menuAnchor = anchor;
                renderMenu();
                placeMenu();
                return;
            }
        });

        body.addEventListener('input', (event) => {
            const search = event.target.closest('[data-sk-search]');
            if (search) {
                STATE.keyword = search.value;
                render();
                const next = el('skBody').querySelector('[data-sk-search]');
                if (next) {
                    next.focus();
                    try { next.setSelectionRange(next.value.length, next.value.length); }
                    catch (_e) { /* noop */ }
                }
                return;
            }
            const content = event.target.closest('[data-sk-content]');
            if (content && STATE.draft) {
                const file = draftFiles().find((f) => f.path === STATE.activeFile);
                if (file) file.content = content.value;
                STATE.dirty = true;
                STATE.caret = {
                    start: content.selectionStart,
                    end: content.selectionEnd,
                };
                // The form and the file are two views of one skill — when
                // the file is edited directly, the form follows.
                if (STATE.activeFile === 'SKILL.md') rederiveFromSkillMd();
                return;
            }
            const name = event.target.closest('[data-sk-name]');
            if (name && STATE.draft) {
                STATE.draft.dirName = name.value;
                STATE.dirNameAuto = false;
                STATE.dirty = true;
                return;
            }
            const displayName = event.target.closest('[data-sk-displayname]');
            if (displayName && STATE.draft) {
                STATE.draft.displayName = displayName.value;
                STATE.dirty = true;
                // The folder name follows the display name until the user
                // types one by hand.
                if (STATE.dirNameAuto) {
                    const m = model();
                    const slug = m ? m.slugify(displayName.value) : '';
                    STATE.draft.dirName = slug;
                    const field = el('skBody').querySelector('[data-sk-name]');
                    if (field) field.value = slug;
                }
                return;
            }
            const desc = event.target.closest('[data-sk-desc]');
            if (desc && STATE.draft) {
                STATE.draft.description = desc.value;
                STATE.dirty = true;
                return;
            }
            const scenario = event.target.closest('[data-sk-scenario]');
            if (scenario && STATE.draft) {
                STATE.draft.scenario = scenario.value;
                STATE.dirty = true;
                return;
            }
            const usage = event.target.closest('[data-sk-usage]');
            if (usage && STATE.draft) {
                STATE.draft.usage = usage.value;
                STATE.dirty = true;
                return;
            }
            const output = event.target.closest('[data-sk-output]');
            if (output && STATE.draft) {
                STATE.draft.output = output.value;
                STATE.dirty = true;
                return;
            }
            const runArgs = event.target.closest('[data-sk-runargs]');
            if (runArgs) {
                STATE.run.args = runArgs.value;
                return;
            }
        });

        body.addEventListener('change', (event) => {
            const script = event.target.closest('[data-sk-runscript]');
            if (script) {
                STATE.run.script = script.value;
                return;
            }
            const cover = event.target.closest('[data-sk-coverinput]');
            if (cover && cover.files && cover.files[0] && STATE.draft) {
                const file = cover.files[0];
                const reader = new FileReader();
                reader.onload = () => {
                    STATE.draft.cover = String(reader.result || '');
                    STATE.dirty = true;
                    render();
                };
                reader.onerror = () => {
                    toast('这张图片读不出来。', 'error');
                };
                reader.readAsDataURL(file);
            }
        });

        body.addEventListener('keydown', (event) => {
            // Ctrl/Cmd+S saves — the window is the editor, so the
            // shortcut belongs here.
            if ((event.ctrlKey || event.metaKey) &&
                String(event.key || '').toLowerCase() === 's') {
                event.preventDefault();
                saveDraft();
                return;
            }
            // Enter on a list row opens the skill. The row is a span with
            // ``role="button"``, so the browser does not do it for us.
            const row = event.target.closest('[data-sk-pick]');
            if (row && event.key === 'Enter') {
                event.preventDefault();
                selectSkill(row.dataset.skPick);
                return;
            }
            // ↑ / ↓ walk the list. The focus stays in the sidebar, so the
            // user can scan the library without reaching for the mouse.
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                const inField = event.target.closest('input, textarea, select');
                if (inField) return;
                const list = filteredSkills();
                if (!list.length) return;
                const index = list.findIndex((item) => item.name === STATE.selected);
                const step = event.key === 'ArrowDown' ? 1 : -1;
                const next = index < 0
                    ? 0
                    : Math.max(0, Math.min(list.length - 1, index + step));
                event.preventDefault();
                selectSkill(list[next].name);
            }
        });
    }

    /* ── The 「⋯」 menu events ─────────────────────────────────────── */

    function bindMenu() {
        const node = ensureMenu();
        node.addEventListener('click', (event) => {
            if (event.target.closest('[data-sk-copydir]')) { copyDirName(); return; }
            if (event.target.closest('[data-sk-rename]')) { renameDir(); return; }
            if (event.target.closest('[data-sk-del]')) { deleteSkill(); return; }
        });
        document.addEventListener('mousedown', (event) => {
            if (!STATE.menuOpen) return;
            if (node.contains(event.target)) return;
            if (event.target.closest && event.target.closest('[data-sk-menu]')) return;
            closeMenu();
        }, true);
    }

    /* ── Window ─────────────────────────────────────────────────────── */

    function windowOptions() {
        const compact = window.innerWidth < 1100;
        return {
            title: '技能管理',
            icon: '',
            width: compact ? '94%' : 1080,
            height: compact ? '88%' : 700,
            x: 'center',
            y: 'center',
            // WinBox only understands a handful of options. ``noClose``,
            // ``frame``, ``headerBackground``, ``headerColor``,
            // ``bodyBackground`` and ``radius`` are **not** part of its
            // API (winbox.min.js) — they were silently ignored, which is
            // why the window kept the stock blue frame with a white
            // title and white control glyphs. The chrome is now driven
            // by the ``.winbox-skills-window`` rules in skills.css, so
            // the class is all that is needed here.
            class: 'winbox-skills-window',
            background: '#fff',
            border: 0,
            onclose: onWindowClose,
        };
    }

    /**
     * The unsaved-changes guard on the window's own close button.
     *
     * WinBox asks synchronously, so the question is asked
     * asynchronously and the close is cancelled in the meantime. The
     * second close (the one the user confirms) is let through.
     */
    function onWindowClose() {
        if (!STATE.dirty) return false;
        if (STATE.allowClose) {
            STATE.allowClose = false;
            return false;
        }
        guardClose();
        return true;
    }

    async function guardClose() {
        const ok = await confirmDiscard('关闭窗口');
        if (!ok) return;
        // The changes are being thrown away on purpose, so the flag has
        // to go with them. Leaving it set would make the next open ask
        // about a draft that no longer exists.
        STATE.dirty = false;
        STATE.allowClose = true;
        const wb = STATE.winbox;
        if (wb && wb.window && wb.window.isConnected) wb.close();
        else close();
    }

    function ensureWindow() {
        let wb = STATE.winbox;
        if (wb && wb.window && wb.window.isConnected) {
            if (wb.hidden) wb.show();
            // Bring it to the front. The 技能 panel is a window too and
            // the two share the same stacking band, so without this the
            // manager could open *underneath* the panel the user just
            // came from — and clicking it would do nothing.
            wb.focus();
            return wb;
        }
        if (typeof window.WinBox !== 'function') return null;
        wb = new window.WinBox(windowOptions());
        STATE.winbox = wb;
        const body = document.createElement('div');
        body.className = 'sk-root';
        body.id = 'skBody';
        const wrapper = document.createElement('div');
        wrapper.className = 'winbox-content-wrapper';
        wrapper.appendChild(body);
        wb.body.textContent = '';
        wb.body.appendChild(wrapper);
        bind(body);
        bindMenu();
        render();
        return wb;
    }

    async function open(options) {
        const opts = options || {};
        const wb = ensureWindow();
        if (!wb) return null;
        // The list has to be fetched before the first paint -- otherwise the
        // window opens showing an empty sidebar.
        await loadSkills();
        if (opts.new) {
            await newSkill();
            return wb;
        }
        if (opts.skill) await selectSkill(opts.skill);
        else if (!STATE.selected && STATE.skills.length) {
            await selectSkill(STATE.skills[0].name);
        }
        render();
        return wb;
    }

    function close() {
        const wb = STATE.winbox;
        if (wb && wb.window && wb.window.isConnected) wb.close();
    }

    /* ── Staying in sync ─────────────────────────────────────────────── */

    // Set while this window is writing. The store fires a change event
    // for **every** write — including the ones this window makes — so
    // without the flag the change handler would race the save: it could
    // reload the list and clear the draft while the save is still in
    // flight.
    let saving = false;

    // The library changed somewhere else — the 技能 panel deleted a
    // skill, the composer starred one, a template was installed. The
    // window is one of the three surfaces that show the library, so it
    // has to reflect the change immediately.
    async function onLibraryChange() {
        await loadSkills();
        // The skill being edited may have just been deleted.
        if (STATE.selected &&
            !STATE.skills.some((item) => item.name === STATE.selected)) {
            // A write of our own is in flight — the list is simply one
            // step behind. Touching the draft here would wipe the very
            // thing that is being saved.
            if (saving) {
                render();
                return;
            }
            if (STATE.dirty) {
                toast('技能「' + STATE.selected + '」已被删除，未保存的修改也一起没了。', 'error');
            }
            STATE.selected = '';
            STATE.draft = null;
            STATE.dirty = false;
        }
        render();
    }

    const store_ = store();
    if (store_ && typeof store_.subscribe === 'function') {
        store_.subscribe(onLibraryChange);
    }

    window.MagpieSkillManager = {
        open: open,
        close: close,
        // The create dialog and the chat panel both report through this,
        // so the message shows up wherever the user is looking.
        toast: toast,
        reload: async function () {
            await loadSkills();
            render();
        },
        // The chat drawer sets this so a new skill shows up in the list
        // without a full reload.
        onCreated: null,
        state: STATE,
    };
})(window);
