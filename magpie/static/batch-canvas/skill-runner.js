/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 图库助手 Skill 直通车

不打开图库助手，直接在全局提示词区里选中 Skill、用图库助手配置的
文本模型看着参考图池生成提示词，实时显示思考过程，结束后由服务端
自动裂变成卡片。

Skill 菜单复用图库助手输入栏那套 ``chat-skill-pop`` 的样式与交互：
分组页签、搜索、收藏星标、就地改中文名、创建 / 全部技能入口。

   这一段是**分段脚本** —— 与其余分段拼进同一个闭包执行，顶层
   函数与 State / api / scheduleRender / loadCanvas / chooseFissionMode
   等互相可见。
   ═══════════════════════════════════════════════════════════════════ */

window.MagpieBatchCanvasParts = window.MagpieBatchCanvasParts || [];

window.MagpieBatchCanvasParts.push(
    function (window) {

    /** Skill 分组页签 —— 与图库助手输入栏一致。 */
    const SKILL_MENU_TABS = [
        { id: 'general', label: '通用' },
        { id: 'favorite', label: '收藏我的' },
        { id: 'all', label: '全部' },
    ];

    function skillIcon(name, size) {
        const paths = {
            plus: '<path d="M12 5v14M5 12h14"/>',
            search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
            check: '<path d="M20 6 9 17l-5-5"/>',
            star: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3Z"/>',
            edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
        };
        return '<svg viewBox="0 0 24 24" width="' + (size || 12) +
            '" height="' + (size || 12) + '" fill="none" ' +
            'stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (paths[name] || '') + '</svg>';
    }

    function skillLabel(skill) {
        if (!skill) return '';
        return skill.displayName || skill.title || skill.name || '';
    }

    function skillLabelFor(name) {
        const found = (State.skills || []).find((s) => s.name === name);
        return skillLabel(found) || name || '';
    }

    function skillInitial(skill) {
        return String(skillLabel(skill) || '?').trim().charAt(0) || '?';
    }

    /**
     * 加载图库助手的 Skill 清单和文本模型配置。
     *
     * 两个接口都是图库助手自己在用的 —— 不另建一套配置，保证
     * 「设置里选的文本模型」与「画布生成提示词用的文本模型」永远一致。
     */
    function loadSkillContext() {
        const skillStore = window.MagpieSkillStore;
        if (skillStore && typeof skillStore.list === 'function') {
            Promise.resolve(skillStore.list()).then((result) => {
                const skills = (result && (result.skills || result)) || [];
                State.skills = Array.isArray(skills) ? skills : [];
                if (State.skillName
                    && !State.skills.some((s) => s.name === State.skillName)) {
                    State.skillName = '';
                }
                if (State.skillMenuOpen) renderSkillMenu();
                scheduleRender();
            }).catch(() => {});
        } else {
            api('/api/skills').then((data) => {
                const skills = (data && data.skills) || [];
                State.skills = Array.isArray(skills) ? skills : [];
                if (State.skillName
                    && !State.skills.some((s) => s.name === State.skillName)) {
                    State.skillName = '';
                }
                if (State.skillMenuOpen) renderSkillMenu();
                scheduleRender();
            }).catch(() => {});
        }
        api('/api/chat/models').then((data) => {
            if (!data) return;
            State.textModel = data.defaultModel || '';
            State.textModelName = data.defaultModelName || '';
            scheduleRender();
        }).catch(() => {});
    }

    /**
     * 弹层里的技能清单 —— 与图库助手一样：有搜索词时横跨所有分组。
     */
    function skillMenuList() {
        const all = State.skills || [];
        const keyword = String(State.skillMenuQuery || '').trim().toLowerCase();
        const list = keyword ? all.filter((skill) =>
            String(skill.name || '').toLowerCase().includes(keyword) ||
            String(skill.displayName || '').toLowerCase().includes(keyword) ||
            String(skill.title || '').toLowerCase().includes(keyword) ||
            String(skill.description || '').toLowerCase().includes(keyword)) : all;
        if (keyword || State.skillMenuTab === 'all') return list;
        if (State.skillMenuTab === 'favorite') {
            return list.filter((skill) => skill.favorite);
        }
        return list.filter((skill) => !skill.favorite);
    }

    function skillMenuTabCount(tab) {
        const all = State.skills || [];
        if (tab === 'favorite') return all.filter((s) => s.favorite).length;
        if (tab === 'general') return all.filter((s) => !s.favorite).length;
        return all.length;
    }

    function skillMenuItemHtml(skill) {
        const name = String(skill.name || '');
        const label = skillLabel(skill);
        const on = name === State.skillName;
        const renaming = State.skillRename === name;
        return '<div class="chat-skill-pop__item' +
            (on ? ' is-on' : '') + (renaming ? ' is-renaming' : '') +
            '" role="button" tabindex="0" aria-pressed="' +
            (on ? 'true' : 'false') + '" data-bc-skill-pick="' + esc(name) + '">' +
            '<span class="chat-skill-pop__cover">' +
              (skill.cover
                ? '<img src="' + esc(skill.cover) + '" alt="" />'
                : esc(skillInitial(skill))) +
            '</span>' +
            '<span class="chat-skill-pop__text">' +
              (renaming
                ? '<input type="text" class="chat-skill-pop__nameinput" ' +
                  'data-bc-skill-name-input value="' +
                  esc(State.skillRenameText) + '" placeholder="中文名" ' +
                  'maxlength="64" autocomplete="off" aria-label="技能的中文名" />'
                : '<span class="chat-skill-pop__name">' + esc(label) + '</span>') +
              '<span class="chat-skill-pop__id">/' + esc(name) + '</span>' +
              '<span class="chat-skill-pop__desc">' +
                esc(skill.description || '（无描述）') + '</span>' +
            '</span>' +
            '<span class="chat-skill-pop__tick" aria-hidden="true">' +
              (on ? skillIcon('check', 10) : '') +
            '</span>' +
            '<button type="button" class="chat-skill-pop__star' +
              (skill.favorite ? ' is-on' : '') +
              '" data-bc-skill-star="' + esc(name) + '" title="' +
              (skill.favorite ? '取消收藏' : '收藏这个技能') +
              '" aria-label="' +
              (skill.favorite ? '取消收藏' : '收藏这个技能') + '">' +
              skillIcon('star', 12) +
            '</button>' +
            (renaming
              ? '<button type="button" class="chat-skill-pop__rename" ' +
                'data-bc-skill-edit-save title="保存" aria-label="保存中文名">' +
                skillIcon('check', 12) + '</button>' +
                '<button type="button" class="chat-skill-pop__rename" ' +
                'data-bc-skill-edit-cancel title="取消" aria-label="取消改名">' +
                '×</button>'
              : '<button type="button" class="chat-skill-pop__rename" ' +
                'data-bc-skill-rename="' + esc(name) + '" ' +
                'title="改成中文名" aria-label="把这个技能改成中文名">' +
                skillIcon('edit', 12) + '</button>') +
          '</div>';
    }

    /** 整块弹层 HTML —— 直接复用 skills.css 里的 chat-skill-pop 样式。 */
    function skillMenuHtml() {
        const list = skillMenuList();
        const empty = !list.length
            ? '<div class="chat-skill-pop__empty">' +
                (String(State.skillMenuQuery || '').trim()
                  ? '没有匹配的技能'
                  : (State.skillMenuTab === 'favorite'
                    ? '还没有收藏的技能。点右边的星标可以收藏。'
                    : '还没有技能。点「创建」做一个。')) +
              '</div>'
            : '';
        return '<div class="chat-skill-pop" id="bcSkillMenu">' +
            '<div class="chat-skill-pop__head">' +
              '<span class="chat-skill-pop__title">Skill</span>' +
              '<span class="chat-skill-pop__spacer"></span>' +
              '<button type="button" class="chat-skill-pop__create" ' +
                'data-bc-skill-create title="创建一个新技能">' +
                skillIcon('plus', 11) + '<span>创建</span>' +
              '</button>' +
              '<button type="button" class="chat-skill-pop__create" ' +
                'data-bc-skill-studio title="全部技能">' +
                '<span>全部</span>' +
              '</button>' +
            '</div>' +
            '<div class="chat-skill-pop__tabs">' +
              SKILL_MENU_TABS.map((tab) =>
                '<button type="button" class="chat-skill-pop__tab' +
                (State.skillMenuTab === tab.id ? ' is-active' : '') +
                '" data-bc-skill-tab="' + tab.id + '">' +
                tab.label +
                (tab.id === 'all' ? ''
                  : '<span class="chat-skill-pop__tabcount">' +
                    (skillMenuTabCount(tab.id) || '') + '</span>') +
                '</button>').join('') +
            '</div>' +
            '<div class="chat-skill-pop__searchrow">' +
              skillIcon('search', 12) +
              '<input type="search" class="chat-skill-pop__search" ' +
                'data-bc-skill-search placeholder="搜索 Skill" ' +
                'value="' + esc(State.skillMenuQuery) + '" />' +
            '</div>' +
            '<div class="chat-skill-pop__list">' +
              list.map(skillMenuItemHtml).join('') + empty +
            '</div>' +
          '</div>';
    }

    /** 弹层贴在触发按钮上：左边缘与按钮对齐，优先向下展开。 */
    function placeSkillMenu() {
        const node = State._skillMenuNode;
        const btn = document.getElementById('bcSkillBtn');
        if (!node || !btn || !btn.getBoundingClientRect) return;
        const rect = btn.getBoundingClientRect();
        const margin = 8;
        const gap = 6;
        const width = node.offsetWidth || 280;
        const height = node.offsetHeight || 400;
        let left = rect.left;
        if (left + width > window.innerWidth - margin) {
            left = Math.min(rect.right - width, window.innerWidth - width - margin);
        }
        left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
        let top = rect.bottom + gap;
        if (top + height > window.innerHeight - margin && rect.top - gap - height >= margin) {
            top = rect.top - gap - height;
        }
        node.style.left = Math.round(left) + 'px';
        node.style.top = Math.round(top) + 'px';
    }

    function closeSkillMenu() {
        State.skillMenuOpen = false;
        State.skillRename = '';
        State.skillRenameText = '';
        if (State._skillMenuNode) {
            if (State._skillMenuNode.parentNode) {
                State._skillMenuNode.parentNode.removeChild(State._skillMenuNode);
            }
            State._skillMenuNode = null;
        }
    }

    /** 弹层容器 —— 只建一次，避免每次重画都换掉搜索框导致失焦。 */
    const skillMenuNode = typeof document.createElement === 'function'
        ? document.createElement('div') : null;
    if (skillMenuNode) skillMenuNode.style.position = 'fixed';

    /** 就地更新弹层内容，不重画整个画布，也不碰用户正在编辑的 textarea。 */
    function renderSkillMenu() {
        if (!State.skillMenuOpen) return;
        if (!State._skillMenuNode || !State._skillMenuNode.parentNode) {
            if (!document.body) return;
            if (!skillMenuNode.parentNode) document.body.appendChild(skillMenuNode);
            State._skillMenuNode = skillMenuNode;
        }
        const node = State._skillMenuNode;
        node.innerHTML = skillMenuHtml();
        placeSkillMenu();
    }

    function openSkillMenu() {
        if (State.skillMenuOpen) {
            closeSkillMenu();
            return;
        }
        State.skillMenuOpen = true;
        State.skillMenuQuery = '';
        State.skillMenuTab = 'general';
        State.skillRename = '';
        State.skillRenameText = '';
        renderSkillMenu();
    }

    function skillStore() {
        return window.MagpieSkillStore || null;
    }

    function toastSkillError(err) {
        const detail = (err && err.message) ? err.message : String(err || '');
        if (window.MagpieSkillManager && typeof window.MagpieSkillManager.toast === 'function') {
            window.MagpieSkillManager.toast(detail || '操作失败');
        } else if (typeof toast === 'function') {
            toast(detail || '操作失败', 'error');
        }
    }

    function toggleSkillFavorite(name) {
        const store = skillStore();
        if (!store || typeof store.setFavorite !== 'function') return;
        const skill = (State.skills || []).find((s) => s.name === name);
        Promise.resolve(store.setFavorite(name, !(skill && skill.favorite)))
            .then(() => loadSkillContext())
            .catch(toastSkillError);
    }

    function startSkillRename(name) {
        const skill = (State.skills || []).find((s) => s.name === name);
        if (!skill) return;
        State.skillRename = name;
        State.skillRenameText = skill.displayName || skill.title || '';
        renderSkillMenu();
        const input = State._skillMenuNode
            ? State._skillMenuNode.querySelector('[data-bc-skill-name-input]')
            : null;
        if (input && typeof input.focus === 'function') {
            input.focus();
            try {
                input.setSelectionRange(input.value.length, input.value.length);
            } catch (err) {}
        }
    }

    function cancelSkillRename() {
        State.skillRename = '';
        State.skillRenameText = '';
        renderSkillMenu();
    }

    function commitSkillRename(name) {
        const text = String(State.skillRenameText || '').trim();
        cancelSkillRename();
        if (!text) return;
        const store = skillStore();
        if (!store || typeof store.setDisplayName !== 'function') return;
        Promise.resolve(store.setDisplayName(name, text))
            .then(() => {
                loadSkillContext();
                if (window.MagpieSkillManager
                    && typeof window.MagpieSkillManager.toast === 'function') {
                    window.MagpieSkillManager.toast('已改成中文名：' + text);
                }
            })
            .catch(toastSkillError);
    }

    function openSkillCreator(anchor) {
        const entry = window.MagpieSkillCreateEntry;
        if (entry && typeof entry.open === 'function') {
            entry.onCreated = () => loadSkillContext();
            entry.open({ anchor: anchor });
        } else if (window.MagpieSkillManager
            && typeof window.MagpieSkillManager.open === 'function') {
            window.MagpieSkillManager.open({ new: true });
        }
    }

    function openSkillStudio() {
        closeSkillMenu();
        const picker = window.MagpieSkillPicker;
        if (!picker || typeof picker.open !== 'function') return;
        picker.onSelect = (names) => {
            State.skillName = (names && names.length) ? String(names[0]) : '';
            scheduleRender();
        };
        picker.open({ selected: State.skillName ? [State.skillName] : [] });
    }

    /** 弹层的事件委托：挂捕获阶段的 click，先于画布上别的关闭菜单监听。 */
    function onSkillMenuClick(event) {
        const target = event.target;
        if (!target || !target.closest) return;
        // 触发按钮自己绑了 click（含 stopPropagation），这里直接放过，
        // 免得捕获阶段和按钮本身各开关一次、互相抵消。
        if (target.closest('#bcSkillBtn')) return;

        const star = target.closest('[data-bc-skill-star]');
        if (star) {
            event.stopPropagation();
            toggleSkillFavorite(star.getAttribute('data-bc-skill-star'));
            return;
        }
        const renameBtn = target.closest('[data-bc-skill-rename]');
        if (renameBtn) {
            event.stopPropagation();
            startSkillRename(renameBtn.getAttribute('data-bc-skill-rename'));
            return;
        }
        if (target.closest('[data-bc-skill-name-input]')) return;
        if (target.closest('[data-bc-skill-edit-save]')) {
            event.stopPropagation();
            commitSkillRename(State.skillRename);
            return;
        }
        if (target.closest('[data-bc-skill-edit-cancel]')) {
            event.stopPropagation();
            cancelSkillRename();
            return;
        }
        const tab = target.closest('[data-bc-skill-tab]');
        if (tab) {
            State.skillMenuTab = tab.getAttribute('data-bc-skill-tab');
            renderSkillMenu();
            return;
        }
        const item = target.closest('[data-bc-skill-pick]');
        if (item) {
            pickSkillMenuItem(item.getAttribute('data-bc-skill-pick'));
            return;
        }
        const create = target.closest('[data-bc-skill-create]');
        if (create) {
            openSkillCreator(create);
            return;
        }
        if (target.closest('[data-bc-skill-studio]')) {
            closeSkillMenu();
            openSkillStudio();
            return;
        }
        if (target.closest('#bcSkillMenu')) return;

        const btn = target.closest('#bcSkillBtn');
        if (btn && !btn.disabled) {
            // 直接绑在按钮上的 click 被别的监听器截走时的兜底。
            if (!State.skillMenuOpen) openSkillMenu();
            return;
        }
        if (State.skillMenuOpen && !target.closest('.skce-menu')
            && !target.closest('.skp') && !target.closest('.sk-root')
            && !target.closest('#skMoreMenu')
            && !target.closest('.winbox-skills-window')) {
            if (State.skillRename) commitSkillRename(State.skillRename);
            closeSkillMenu();
        }
    }

    function onSkillMenuInput(event) {
        const target = event.target;
        if (!target || !target.getAttribute) return;
        if (target.getAttribute('data-bc-skill-search') !== null) {
            State.skillMenuQuery = target.value || '';
            State.skillRename = '';
            renderSkillMenu();
        } else if (target.getAttribute('data-bc-skill-name-input') !== null) {
            State.skillRenameText = target.value || '';
        }
    }

    function onSkillMenuKeydown(event) {
        if (!State.skillMenuOpen) return;
        const target = event.target;
        if (target && target.getAttribute
            && target.getAttribute('data-bc-skill-name-input') !== null) {
            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                commitSkillRename(State.skillRename);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                cancelSkillRename();
            }
            return;
        }
        if (event.key === 'Escape') {
            closeSkillMenu();
            return;
        }
        if (target && target.getAttribute
            && target.getAttribute('data-bc-skill-pick') !== null
            && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            pickSkillMenuItem(target.getAttribute('data-bc-skill-pick'));
        }
    }

    function pickSkillMenuItem(name) {
        if (!name || State.skillRename === name) return;
        State.skillName = name;
        closeSkillMenu();
        scheduleRender();
    }

    function onSkillMenuReposition() {
        if (State.skillMenuOpen) placeSkillMenu();
    }

    let skillMenuDocBound = false;
    let skillMenuPosBound = false;
    function bindSkillBar(host) {
        const btn = host.querySelector('#bcSkillBtn');
        if (btn) {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                openSkillMenu();
            });
        }
        const generateBtn = host.querySelector('#bcSkillGenerate');
        const stopBtn = host.querySelector('#bcSkillStop');
        const composerStopBtn = host.querySelector('#bcSkillComposerStop');
        const composerInput = host.querySelector('#bcSkillInput');
        const head = host.querySelector('#bcSkillThinkingHead');
        const newChatBtn = host.querySelector('#bcSkillNewChat');
        const historyBtn = host.querySelector('#bcSkillHistoryBtn');
        const historyBox = host.querySelector('#bcSkillHistory');
        const appendToggle = host.querySelector('#bcSkillAppend');

        if (composerInput) {
            // 草稿回填每次绑定都要做 —— 节点被复用/重画时不能靠
            // 「第一次绑定才填」，否则重画后输入框会空掉刚打的字。
            composerInput.value = State.skillInput || '';
            if (!composerInput._bcBound) {
                composerInput._bcBound = true;
                composerInput.addEventListener('input', () => {
                    State.skillInput = composerInput.value || '';
                    // 打字**就地**开关生成按钮 —— 不选 Skill 时写了文字需求
                    // 就得能点，不必为了亮按钮去触发一次整区重画。
                    // 每次实时查当前节点，避免闭包里拿到已换掉的旧按钮。
                    const btnNow = host.querySelector('#bcSkillGenerate');
                    if (btnNow) {
                        btnNow.disabled = !!State.skillBusy
                            || !String(State.skillInput || '').trim();
                    }
                });
                composerInput.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        const btnNow = host.querySelector('#bcSkillGenerate');
                        if (btnNow && !btnNow.disabled) {
                            skillGenerate(btnNow);
                        }
                    }
                });
            }
        }
        if (composerStopBtn && !composerStopBtn._bcBound) {
            composerStopBtn._bcBound = true;
            composerStopBtn.addEventListener('click', stopSkillGenerate);
        }
        if (newChatBtn && !newChatBtn._bcBound) {
            newChatBtn._bcBound = true;
            newChatBtn.addEventListener('click', newSkillChat);
        }
        if (historyBtn && !historyBtn._bcBound) {
            historyBtn._bcBound = true;
            historyBtn.addEventListener('click', toggleSkillHistory);
        }
        if (historyBox && !historyBox._bcBound) {
            historyBox._bcBound = true;
            historyBox.addEventListener('click', (event) => {
                const delOk = event.target.closest
                    ? event.target.closest('[data-skill-history-del-confirm]') : null;
                if (delOk) {
                    event.stopPropagation();
                    deleteSkillSession(
                        delOk.getAttribute('data-skill-history-del-confirm'));
                    return;
                }
                const delCancel = event.target.closest
                    ? event.target.closest('[data-skill-history-del-cancel]') : null;
                if (delCancel) {
                    event.stopPropagation();
                    State.skillHistoryConfirmId = '';
                    scheduleRender(['prompt']);
                    return;
                }
                const delBtn = event.target.closest
                    ? event.target.closest('[data-skill-history-del]') : null;
                if (delBtn) {
                    event.stopPropagation();
                    askDeleteSkillSession(
                        delBtn.getAttribute('data-skill-history-del'));
                    return;
                }
                const row = event.target.closest
                    ? event.target.closest('[data-skill-history-open]') : null;
                if (row) {
                    switchSkillSession(
                        row.getAttribute('data-skill-history-open'));
                }
            });
        }
        if (appendToggle && !appendToggle._bcBound) {
            appendToggle._bcBound = true;
            appendToggle.addEventListener('change', () => {
                State.skillMode = appendToggle.checked ? 'append' : 'replace';
                scheduleRender(['prompt']);
            });
        }

        if (generateBtn && !generateBtn._bcBound) {
            generateBtn._bcBound = true;
            generateBtn.addEventListener('click', () => skillGenerate(generateBtn));
        }
        if (stopBtn && !stopBtn._bcBound) {
            stopBtn._bcBound = true;
            stopBtn.addEventListener('click', stopSkillGenerate);
        }
        if (head && !head._bcBound) {
            head._bcBound = true;
            head.addEventListener('click', () => {
                State.skillThinkingOpen = !State.skillThinkingOpen;
                scheduleRender();
            });
        }
        if (!skillMenuDocBound && typeof document.addEventListener === 'function') {
            skillMenuDocBound = true;
            document.addEventListener('click', onSkillMenuClick, true);
            document.addEventListener('input', onSkillMenuInput, true);
            document.addEventListener('keydown', onSkillMenuKeydown, true);
        }
        if (!skillHistoryDocBound
                && typeof document.addEventListener === 'function') {
            skillHistoryDocBound = true;
            document.addEventListener('pointerdown',
                onSkillHistoryDocDown, true);
            document.addEventListener('keydown',
                onSkillHistoryKeydown, true);
        }
        if (!skillMenuPosBound && typeof window.addEventListener === 'function') {
            skillMenuPosBound = true;
            window.addEventListener('resize', onSkillMenuReposition);
            window.addEventListener('scroll', onSkillMenuReposition, true);
        }
        if (State.skillMenuOpen) placeSkillMenu();
    }

    /**
     * 发送一条追问（首轮即「生成并裂变」）。
     *
     * 复用图库助手的 chat_sessions 会话 + SSE 流：
     *   1. 确保画布已绑定会话（POST /text-session）；
     *   2. POST /api/chat/sessions/{sid}/messages，带上整池图片、需求、
     *      mode 与 submissionId（防连点双发）；
     *   3. MagpieChatStream 处理 seq 去重 / 精确续传 / turn.persisted；
     *   4. 服务端回合结束后裂变落卡并发 canvas.cards，前端刷新画布。
     */
    function skillGenerate(button) {
        if (State.skillBusy) return;
        const text = String(State.skillInput || '').trim();
        if (!text) {
            toast('填写文字需求，或从「我的指令」挑一条', 'error');
            return;
        }
        const canvasId = State.canvasId;
        if (!canvasId) {
            toast('画布还没准备好，稍后再试', 'error');
            return;
        }
        State.skillInput = '';
        State.skillBusy = true;
        State.skillThinking = '';
        State.skillPreview = '';
        State.skillError = '';
        State.skillThinkingOpen = true;
        startSkillTimer();
        closeSkillMenu();
        if (button) button.disabled = true;
        const submissionId = uuid();
        const mode = State.skillMode === 'append' ? 'append' : 'replace';
        State.skillMessages = (State.skillMessages || []).concat([
            { role: 'user', text: text, status: 'completed' },
            { role: 'assistant', text: '', reasoning: '',
              status: 'generating', turnId: '' },
        ]);
        scheduleRender(['prompt']);

        ensureSkillSession(false)
            .then((sid) => api(
                '/api/chat/sessions/' + encodeURIComponent(sid) + '/messages', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        text: text,
                        images: skillPoolImages(),
                        skills: [],
                        mode: mode,
                        submissionId: submissionId,
                        agentName: 'batch-canvas',
                    }),
                }))
            .then((data) => {
                if (!data) throw new Error('发送失败');
                if (data.duplicate) {
                    return bindSkillSession({ id: canvasId });
                }
                const turnId = data.turnId || '';
                State.skillTurnId = turnId;
                const assistant = State.skillMessages.find((m) =>
                    m.role === 'assistant' && !m.turnId);
                if (assistant) assistant.turnId = turnId;
                if (State.skillStream && turnId) {
                    State.skillStream.setActiveTurn(turnId);
                }
                State.skillBusy = false;
                paintSkillStream();
                return null;
            })
            .catch((err) => {
                State.skillBusy = false;
                finishSkillTimer();
                State.skillError = (err && err.message) || '发送失败';
                const last = State.skillMessages[State.skillMessages.length - 1];
                if (last && last.role === 'assistant') {
                    last.status = 'error';
                    last.error = State.skillError;
                } else {
                    State.skillMessages.push({
                        role: 'system', text: State.skillError, status: 'error',
                    });
                }
                toast(State.skillError, 'error');
                paintSkillStream();
                scheduleRender(['prompt']);
            });
    }

    /** 停止生成 —— 走 chat 的 /stop，不断 SSE 连接。 */
    function stopSkillGenerate() {
        const sid = State.skillSessionId;
        if (sid) {
            api('/api/chat/sessions/' + encodeURIComponent(sid) + '/stop', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            }).catch(() => {});
        }
        State.skillBusy = false;
        finishSkillTimer();
        paintSkillStream();
        scheduleRender(['prompt']);
    }


    /** 拉这张画布的文本生成历史会话列表（新建对话的旧会话都在这里）。 */
    function loadSkillHistory() {
        if (!State.canvasId) return Promise.resolve(State.skillSessions || []);
        State.skillHistoryLoading = true;
        return api('/api/batch/canvases/' +
            encodeURIComponent(State.canvasId) + '/text-sessions')
            .then((data) => {
                State.skillHistoryLoading = false;
                if (!data) return State.skillSessions || [];
                State.skillSessions = data.sessions || [];
                return State.skillSessions;
            })
            .catch(() => {
                State.skillHistoryLoading = false;
                return State.skillSessions || [];
            });
    }

    /** 展开 / 收起历史下拉菜单 —— 展开时总是现拉一次，列表不吃过期缓存。 */
    function toggleSkillHistory() {
        if (State.skillBusy) return;
        State.skillHistoryOpen = !State.skillHistoryOpen;
        if (!State.skillHistoryOpen) {
            State.skillHistoryConfirmId = '';
            scheduleRender(['prompt']);
            return;
        }
        loadSkillHistory().then(() => scheduleRender(['prompt']));
        scheduleRender(['prompt']);
    }

    /** 切回一条历史对话：先让画布改绑，再回填它的消息。 */
    function switchSkillSession(sid) {
        if (!sid || State.skillBusy || sid === State.skillSessionId) {
            State.skillHistoryOpen = false;
            scheduleRender(['prompt']);
            return Promise.resolve(null);
        }
        return api('/api/batch/canvases/' +
            encodeURIComponent(State.canvasId) + '/text-session', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId: sid }),
            }).then(() => {
                if (State.canvas) State.canvas.chatSessionId = sid;
                State.skillHistoryOpen = false;
                State.skillHistoryConfirmId = '';
                return bindSkillSession({
                    id: State.canvasId, chatSessionId: sid,
                });
            }).then(() => loadSkillHistory())
            .then(() => scheduleRender(['prompt']))
            .catch((err) => {
                toast((err && err.message) || '切换对话失败', 'error');
                scheduleRender(['prompt']);
            });
    }

    /** 删除先就地确认（和图库助手一致）：第一下只换成 ✓/✕。 */
    function askDeleteSkillSession(sid) {
        if (!sid || State.skillBusy) return;
        State.skillHistoryConfirmId = sid;
        scheduleRender(['prompt']);
    }

    let skillHistoryDocBound = false;

    /** 收起历史下拉（点外面 / Esc）。 */
    function closeSkillHistory() {
        if (!State.skillHistoryOpen) return;
        State.skillHistoryOpen = false;
        State.skillHistoryConfirmId = '';
        scheduleRender(['prompt']);
    }

    function onSkillHistoryDocDown(event) {
        if (!State.skillHistoryOpen) return;
        const t = event.target;
        const inside = t && t.closest
            ? t.closest('#bcSkillHistory, #bcSkillHistoryBtn') : null;
        if (!inside) closeSkillHistory();
    }

    function onSkillHistoryKeydown(event) {
        if (!State.skillHistoryOpen || event.key !== 'Escape') return;
        if (State.skillHistoryConfirmId) {
            State.skillHistoryConfirmId = '';
            scheduleRender(['prompt']);
            return;
        }
        closeSkillHistory();
    }

    /** 删一条历史对话；删的是当前对话时自动切到下一条，没有就清空。 */
    function deleteSkillSession(sid) {
        if (!sid || State.skillBusy) return Promise.resolve(null);
        const wasCurrent = sid === State.skillSessionId;
        State.skillHistoryConfirmId = '';
        return api('/api/chat/sessions/' + encodeURIComponent(sid), {
            method: 'DELETE',
        }).then(() => loadSkillHistory()).then(() => {
            const rest = State.skillSessions || [];
            if (!wasCurrent) {
                scheduleRender(['prompt']);
                return null;
            }
            if (rest.length) {
                return switchSkillSession(rest[0].id);
            }
            if (State.skillStream
                    && typeof State.skillStream.disconnect === 'function') {
                State.skillStream.disconnect();
            }
            State.skillStream = null;
            State.skillSessionId = '';
            State.skillMessages = [];
            State.skillTurnId = '';
            State.skillThinking = '';
            State.skillPreview = '';
            State.skillError = '';
            if (State.canvas) State.canvas.chatSessionId = '';
            scheduleRender(['prompt']);
            return null;
        }).catch((err) => {
            toast((err && err.message) || '删除对话失败', 'error');
        });
    }

    /** 新建对话 —— 旧会话保留在图库助手历史里，可随时打开续聊。
     *
     * 当前对话还是空的（没有用户/助手消息）时点了不新建 ——
     * 否则每点一下就往图库助手历史里多塞一条空会话。已打的草稿
     * 留着不动，等用户发第一条消息后再点新建才有意义。 */
    function newSkillChat() {
        if (State.skillBusy) return;
        const hasTurn = (State.skillMessages || []).some((m) =>
            m && (m.role === 'user' || m.role === 'assistant'));
        if (!hasTurn) return;
        ensureSkillSession(true)
            .then(() => {
                State.skillHistoryOpen = false;
                State.skillHistoryConfirmId = '';
                toast('已新建画布对话');
                return loadSkillHistory();
            })
            .then(() => scheduleRender(['prompt']))
            .catch((err) => toast((err && err.message) || '新建对话失败', 'error'));
    }

    });

/* ═══════════════════════════════════════════════════════════════════
   画布文本生成 · 持续对话会话（复用图库助手 chat_sessions）

   ``bindSkillSession`` 在 loadCanvas 时回填历史并接上 SSE；
   ``ensureSkillSession`` 建 / 取画布绑定的会话；
   ``skillPoolImages`` / ``skillGenerate`` / ``stopSkillGenerate`` /
   ``newSkillChat`` 驱动对话与裂变落卡。
   ═══════════════════════════════════════════════════════════════════ */
window.MagpieBatchCanvasParts.push(
    function (window) {

    function uuid() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            return window.crypto.randomUUID();
        }
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = Math.random() * 16 | 0;
            return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
    }

    /** 从 GET /api/chat/sessions/{sid} 的历史回填对话气泡。 */
    function skillMessagesFromSession(data) {
        const raw = (data && data.messages) || [];
        return raw.filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
            .map((m) => ({
                role: m.role,
                text: m.text || '',
                reasoning: m.reasoning || '',
                status: m.status || 'completed',
                error: m.error || '',
                turnId: m.turnId || '',
            }));
    }

    /** 把会话历史整理成当前轮次的流状态。 */
    function syncSkillTurnFromMessages() {
        const list = State.skillMessages || [];
        let last = null;
        for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i].role === 'assistant') { last = list[i]; break; }
        }
        State.skillTurnId = (last && last.turnId) || '';
        State.skillThinking = (last && last.reasoning) || '';
        State.skillPreview = '';
        State.skillBusy = !!last && (last.status === 'generating'
            || last.status === 'running');
        State.skillError = (last && last.error) || '';
    }

    // 画布会话 → 图库助手跟随同步：画布绑定的会话变了（加载画布 / 新建 /
    // 切历史）就广播一次，右侧图库助手在批量模式下切到同一条会话并接
    // 同一条 SSE，于是画布里发什么、助手里就同步显示什么（双向同一条
    // chat_sessions 记录）。去重键存在 window 上而不是新顶层变量：
    // state.js 与 skill-runner.js 两段会拼进同一函数体，重复的 let/const
    // 会直接语法错误。去重：同一画布同一会话不重复广播 —— 每次发送前
    // 都会 ensureSkillSession，若无脑广播会把用户在助手侧手动切走的
    // 会话拽回来；换了画布或换了会话才重新广播。
    function notifyAssistantSkillSession(sid) {
        const target = String(sid || '');
        if (!target) return;
        const key = String(State.canvasId || '') + '|' + target;
        if (window.__magpieBatchChatNotifyKey === key) return;
        window.__magpieBatchChatNotifyKey = key;
        if (typeof window.dispatchEvent !== 'function'
                || typeof CustomEvent !== 'function') return;
        try {
            window.dispatchEvent(new CustomEvent(
                'magpie:batch-chat-session', {
                    detail: {
                        sessionId: target,
                        canvasId: State.canvasId || '',
                    },
                }));
        } catch (err) { /* 广播失败不影响画布自身对话 */ }
    }

    // 在图库助手那边发来的轮次（本画布流里没见过对应消息条目）只补拉
    // 一次历史，免得 onUpdate 高频触发时反复拉同一条会话。
    function skillRemoteTurnsSeen() {
        if (!window.__magpieSkillRemoteTurns) {
            window.__magpieSkillRemoteTurns = new Set();
        }
        return window.__magpieSkillRemoteTurns;
    }

    function maybeBackfillRemoteSkillTurn(turnId) {
        if (!turnId || !State.skillSessionId) return;
        const seen = skillRemoteTurnsSeen();
        if (seen.has(turnId)) return;
        seen.add(turnId);
        const sidAtStart = State.skillSessionId;
        const canvasAtStart = State.canvasId;
        api('/api/chat/sessions/' + encodeURIComponent(sidAtStart))
            .then((data) => {
                // 补拉回来时画布可能已经切走了 —— 只在仍是同一条会话
                // 时才整体回填，免得把另一条会话的消息盖进来。
                if (State.skillSessionId !== sidAtStart
                        || State.canvasId !== canvasAtStart) return;
                State.skillMessages = skillMessagesFromSession(data);
                syncSkillTurnFromMessages();
                scheduleRender(['prompt']);
            })
            .catch(() => { /* 补拉失败就维持现有气泡 */ });
    }

    /** 断开旧流，绑定画布会话并回填历史。 */
    function bindSkillSession(canvas) {
        const sid = (canvas && canvas.chatSessionId) || '';
        if (State.skillStream && typeof State.skillStream.disconnect === 'function') {
            State.skillStream.disconnect();
        }
        State.skillStream = null;
        State.skillSessionId = sid;
        State.skillMessages = [];
        State.skillTurnId = '';
        State.skillThinking = '';
        State.skillPreview = '';
        State.skillError = '';
        State.skillBusy = false;
        stopSkillTimer();
        State.skillStartedAt = 0;
        State.skillElapsedMs = 0;
        if (!sid || !window.MagpieChatStream) {
            scheduleRender(['prompt']);
            return Promise.resolve(null);
        }
        return api('/api/chat/sessions/' + encodeURIComponent(sid))
            .then((data) => {
                if (String(State.canvasId || '') !== String(
                        (canvas && canvas.id) || '')) return null;
                State.skillMessages = skillMessagesFromSession(data);
                syncSkillTurnFromMessages();
                connectSkillStream(sid);
                notifyAssistantSkillSession(sid);
                scheduleRender(['prompt']);
                return data;
            })
            .catch(() => {
                connectSkillStream(sid);
                notifyAssistantSkillSession(sid);
                scheduleRender(['prompt']);
                return null;
            });
    }

    /** 建 / 取画布会话并接上 SSE 流。 */
    function ensureSkillSession(newSession) {
        if (!State.canvasId) return ensureCanvas().then(() =>
            ensureSkillSession(newSession));
        return api('/api/batch/canvases/' +
            encodeURIComponent(State.canvasId) + '/text-session', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(newSession ? { new: true } : {}),
            }).then((data) => {
                const sid = data && data.sessionId;
                if (!sid) throw new Error('未能创建画布对话会话');
                if (newSession) {
                    State.skillSessionId = sid;
                    State.skillMessages = [];
                    State.skillTurnId = '';
                    State.skillThinking = '';
                    State.skillPreview = '';
                    State.skillError = '';
                    State.skillBusy = false;
                    stopSkillTimer();
                    State.skillStartedAt = 0;
                    State.skillElapsedMs = 0;
                } else if (sid !== State.skillSessionId) {
                    State.skillSessionId = sid;
                }
                connectSkillStream(sid);
                notifyAssistantSkillSession(sid);
                if (newSession) loadSkillHistory();
                return sid;
            });
    }

    /** 订阅 chat SSE —— 由 createChatStream 处理 seq 去重与精确续传。 */
    function connectSkillStream(sid) {
        if (!window.MagpieChatStream) return null;
        if (State.skillStream
                && State.skillStream.state.sessionId === sid) {
            return State.skillStream;
        }
        if (State.skillStream && typeof State.skillStream.disconnect === 'function') {
            State.skillStream.disconnect();
        }
        const stream = window.MagpieChatStream.createChatStream({
            onEvent: skillOnStreamEvent,
            onUpdate: paintSkillStream,
        });
        State.skillStream = stream;
        stream.connect(sid);
        return stream;
    }

    /** 非 chat 的标准事件（如 canvas.cards）也交给归约器推进 seq。 */
    function skillOnStreamEvent(event) {
        const stream = State.skillStream;
        if (stream) stream.applyEvent(event);
        const data = event && event.data ? event.data : {};
        if (event && event.type === 'canvas.cards') {
            loadCanvas(State.canvasId).then(() => scheduleRender());
            if (data.empty) {
                appendSystemBubble('本轮没有产出卡片，换个要求再试');
            }
        }
    }

    function appendSystemBubble(text) {
        const list = State.skillMessages || (State.skillMessages = []);
        const last = list[list.length - 1];
        if (last && last.role === 'system' && last.text === text) return;
        list.push({ role: 'system', text: text, status: 'done' });
        paintSkillStream();
    }

    /** 用 chat-stream 的轮次状态刷新对话流最后一条助手消息。 */
    function paintSkillStream() {
        const stream = State.skillStream;
        const turnId = (stream && stream.state.activeTurnId) || State.skillTurnId;
        const turn = stream && stream.getTurn ? stream.getTurn(turnId) : null;
        if (turn) {
            State.skillThinking = turn.reasoning || '';
            State.skillPreview = turn.text || '';
            State.skillError = turn.error || '';
            State.skillBusy = turn.status === 'running';
            const entry = (State.skillMessages || []).find((m) =>
                m.role === 'assistant' && m.turnId === turnId);
            if (entry) {
                entry.reasoning = State.skillThinking;
                entry.text = State.skillPreview;
                entry.status = turn.status === 'error' ? 'error'
                    : (State.skillBusy ? 'generating' : 'completed');
                entry.error = State.skillError;
            } else if (turnId) {
                // 外部（图库助手同一会话）发来的轮次：本地没有对应气泡，
                // SSE 只带回答增量、没有问题文本。补拉一次完整历史，
                // 问题与回答就一起出现在画布里了，和助手侧完全一致。
                maybeBackfillRemoteSkillTurn(turnId);
            }
        }
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const thread = host.querySelector('#bcSkillThread');
        if (!thread) {
            scheduleRender(['prompt']);
            return;
        }
        // 对话流就地重画 —— 不碰输入栏 textarea，光标和草稿都不受影响。
        const html = renderSkillThread();
        if (thread.outerHTML !== html) thread.outerHTML = html;
        const scroller = host.querySelector('#bcSkillThread');
        if (scroller) scroller.scrollTop = scroller.scrollHeight;

                // 流式状态只画对话流本身（含运行中的生成过程面板），
        // 输入栏原样不动，光标和草稿不受影响。
    }

    /** 图池里的每张图按 chat /messages 的 library 形状发送。 */
    function skillPoolImages() {
        normalizePoolSlotTypes();
        const images = [];
        const main = mainImageId();
        if (main) images.push({ kind: 'library', id: Number(main) });
        poolRefs().forEach((ref) => {
            if (!ref || !ref.id) return;
            const id = Number(ref.id);
            if (main && id === Number(main)) return;
            images.push({ kind: 'library', id: id });
        });
        return images;
    }

    });
