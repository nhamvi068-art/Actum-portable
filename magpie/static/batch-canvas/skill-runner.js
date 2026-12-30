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

        if (composerInput) {
            composerInput.value = State.skillInput || '';
            composerInput.addEventListener('input', () => {
                State.skillInput = composerInput.value || '';
                // 打字**就地**开关生成按钮 —— 不选 Skill 时写了文字需求
                // 就得能点，不必为了亮按钮去触发一次整区重画。
                if (generateBtn) {
                    const hasRequirement =
                        !!String(State.skillInput || '').trim();
                    const hasImages =
                        !!(mainImageId() || poolRefs().length);
                    generateBtn.disabled = !!State.skillBusy
                        || !(hasRequirement
                            || (State.skillName && hasImages));
                }
            });
            composerInput.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    if (generateBtn && !generateBtn.disabled) {
                        skillGenerate(generateBtn);
                    }
                }
            });
        }
        if (composerStopBtn) {
            composerStopBtn.addEventListener('click', stopSkillGenerate);
        }

        if (generateBtn) {
            generateBtn.addEventListener('click', () => skillGenerate(generateBtn));
        }
        if (stopBtn) {
            stopBtn.addEventListener('click', stopSkillGenerate);
        }
        if (head) {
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
        if (!skillMenuPosBound && typeof window.addEventListener === 'function') {
            skillMenuPosBound = true;
            window.addEventListener('resize', onSkillMenuReposition);
            window.addEventListener('scroll', onSkillMenuReposition, true);
        }
        if (State.skillMenuOpen) placeSkillMenu();
    }

    function stopSkillGenerate() {
        const stream = State._skillStream;
        State._skillStream = null;
        if (stream && typeof stream.abort === 'function') stream.abort();
        State.skillBusy = false;
        scheduleRender();
    }

    /**
     * 把 SSE 文本流按 ``event: chat`` 帧拆出来，逐条回调。
     *
     * 与 ``chat-stream.js`` 里的解析保持一致：``reasoning.delta`` 进
     * 思考过程，``message.delta`` 进正文预览，``canvas.cards`` 表示
     * 服务端已经把提示词裂变落库，``agent.error`` 表示失败。
     */
    function parseSkillSse(buffer, onEvent) {
        let rest = buffer;
        let index = rest.indexOf('\n\n');
        while (index !== -1) {
            const frame = rest.slice(0, index);
            rest = rest.slice(index + 2);
            let data = '';
            frame.split('\n').forEach((line) => {
                if (line.indexOf('data: ') === 0) data += line.slice(6);
            });
            if (data) {
                try { onEvent(JSON.parse(data)); } catch (err) {}
            }
            index = rest.indexOf('\n\n');
        }
        return rest;
    }

    function stopSkillTimer() {
        if (State._skillTimer) {
            window.clearInterval(State._skillTimer);
            State._skillTimer = null;
        }
    }

    /** 开始实时秒表 —— 和图库助手 ActivityRow 一样每 500ms 刷一次。 */
    function startSkillTimer() {
        stopSkillTimer();
        State.skillStartedAt = Date.now();
        State.skillElapsedMs = 0;
        State._skillTimer = window.setInterval(() => {
            const elapsed = document.querySelector(
                '#batchCanvas .bc-skill-stream__elapsed');
            if (elapsed) elapsed.textContent = skillElapsedText();
        }, 500);
    }

    function finishSkillTimer() {
        stopSkillTimer();
        if (State.skillStartedAt) {
            State.skillElapsedMs = Date.now() - State.skillStartedAt;
        }
    }

    /**
     * 就地刷新流式区域 —— 不重画提示词面板，避免把用户正在编辑的
     * textarea 冲掉，也不必「关掉再展开」才能看到新增量。
     *
     * 首次增量时如果流式节点还没建出来（例如还没触发过 scheduleRender），
     * 才补一次整区渲染把骨架建起来。
     */
    function paintSkillStream() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        let box = host.querySelector('#bcSkillStream');
        if (!box) {
            scheduleRender(['prompt']);
            box = host.querySelector('#bcSkillStream');
            if (!box) return;
        }
        if (State.skillBusy) box.classList.add('is-live');
        else box.classList.remove('is-live');
        const head = box.querySelector('#bcSkillThinkingHead');
        if (head) {
            head.classList.toggle('is-live', State.skillBusy);
            const dot = head.querySelector('.bc-skill-stream__dot');
            if (dot) dot.classList.toggle('is-running', State.skillBusy);
            const label = head.querySelector('.bc-skill-stream__label');
            if (label) {
                label.textContent = State.skillBusy
                    ? (State.skillThinking ? '思考中…' : '等待模型响应…')
                    : (State.skillThinking ? '已思考' : '生成过程');
            }
            const elapsed = head.querySelector('.bc-skill-stream__elapsed');
            if (elapsed) elapsed.textContent = skillElapsedText();
            const arrow = head.querySelector('.bc-skill-stream__arrow');
            if (arrow) arrow.textContent = State.skillThinkingOpen ? '▾' : '▸';
        }
        const body = box.querySelector('.bc-skill-stream__body');
        if (body) {
            const thinking = body.querySelector('.bc-skill-stream__thinking');
            if (thinking) thinking.textContent = State.skillThinking || '';
            const preview = body.querySelector('.bc-skill-stream__preview');
            if (preview) preview.textContent = State.skillPreview || '';
        }
    }

    /**
     * 点「生成并裂变」：
     *   1. 确认追加还是替换（画布已有卡片时）；
     *   2. 带上主图 + 参考图池全部图片 + Skill 名 + 输入框草稿，
     *      调流式接口；
     *   3. 实时就地刷思考过程 / 正文预览 / 思考耗时；
     *   4. 收到 ``canvas.cards`` 或 ``agent.end`` 后 loadCanvas，
     *      卡片自动出现。
     */
    function skillGenerate(button) {
        if (State.skillBusy) return;
        const skillName = State.skillName;
        const main = mainImageId();
        // Skill 生成要看**整池**参考图（人物/调性/卖点/旧兼容图全部一起
        // 多模态发给文本模型），不能因为某人取消勾选就漏掉素材。
        normalizePoolSlotTypes();
        const refs = poolRefs();
        const requirementText = String(State.skillInput || '').trim();
        // Skill **可不选** —— 有文字需求就能直接发，纯文字（没图）
        // 也行；既没选 Skill、文字需求栏又空着，才无可生成。
        if (!skillName && !requirementText) {
            toast('填写文字需求，或先选一个 Skill', 'error');
            return;
        }
        if (!main && !refs.length && !requirementText) {
            toast('先给画布上传或选择基准主图 / 参考图，或填写文字需求', 'error');
            return;
        }
        State.skillBusy = true;
        State.skillThinking = '';
        State.skillPreview = '';
        State.skillError = '';
        State.skillThinkingOpen = true;
        let skillCanvasId = State.canvasId;
        startSkillTimer();
        closeSkillMenu();
        if (button) {
            button.disabled = true;
            button.textContent = '生成中…';
        }
        scheduleRender();

        return chooseFissionMode().then((mode) => {
            if (!mode) {
                State.skillBusy = false;
                finishSkillTimer();
                scheduleRender();
                return null;
            }
            return ensureCanvas().then((canvasId) => {
                skillCanvasId = canvasId;
                const controller = typeof AbortController === 'function'
                    ? new AbortController() : null;
                State._skillStream = controller;
                const body = {
                    skills: skillName ? [skillName] : [],
                    mode: mode,
                    requirement: (State.skillInput || '').trim(),
                    globalPrompt: (State.globalPrompt || '').trim(),
                    count: aiFissionCount(),
                    mainImageId: main,
                    refs: refs.map((ref) => ({
                        id: ref.id,
                        code: ref.code,
                        category: ref.category || poolSlotCategory(ref.slotType),
                        slotType: ref.slotType || 'ref',
                        label: ref.label,
                    })),
                };
                return window.fetch(
                    '/api/batch/canvases/' + encodeURIComponent(canvasId)
                        + '/skill-generate',
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(body),
                        signal: controller ? controller.signal : undefined,
                    });
            });
        }).then((response) => {
            if (!response) return null;
            if (!response.ok || !response.body) {
                return (response.json ? response.json().catch(() => ({})) : {})
                    .then((err) => {
                        throw new Error(err.detail || 'Skill 生成失败');
                    });
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let buffer = '';
            let cardCount = null;
            let cardsLoaded = false;

            function loadGeneratedCards() {
                if (cardsLoaded || !skillCanvasId) return Promise.resolve();
                cardsLoaded = true;
                return loadCanvas(skillCanvasId).then(() => scheduleRender());
            }

            function onEvent(event) {
                const data = event.data || {};
                if (event.type === 'reasoning.delta') {
                    State.skillThinking += data.delta || '';
                    paintSkillStream();
                } else if (event.type === 'message.delta') {
                    State.skillPreview += data.delta || '';
                    if (State.skillPreview.length > 1200) {
                        State.skillPreview = State.skillPreview.slice(-1200);
                    }
                    paintSkillStream();
                } else if (event.type === 'canvas.cards') {
                    cardCount = data.count || 0;
                    // 后端已经落库 —— 立刻刷新卡片，不必等整条流结束。
                    loadGeneratedCards();
                } else if (event.type === 'agent.end') {
                    if (data.cardCount !== undefined) {
                        cardCount = data.cardCount || 0;
                    }
                    // 有些上游在 run_turn 里就发了 agent.end，之后才落卡；
                    // 无论 canvas.cards 有没有到，结束时都再拉一次画布。
                    loadGeneratedCards();
                } else if (event.type === 'agent.error') {
                    State.skillError = data.message || '生成失败';
                }
            }

            function pump() {
                return reader.read().then((step) => {
                    if (step.done) {
                        buffer = parseSkillSse(buffer, onEvent);
                        return;
                    }
                    buffer += decoder.decode(step.value, { stream: true });
                    buffer = parseSkillSse(buffer, onEvent);
                    return pump();
                });
            }

            return pump().then(() => {
                State._skillStream = null;
                State.skillBusy = false;
                finishSkillTimer();
                if (State.skillError) {
                    toast(State.skillError, 'error');
                    State.skillError = '';
                    paintSkillStream();
                    scheduleRender();
                    return;
                }
                // 结束时总拉一次最新画布 —— 后端可能在 agent.end 之后才
                // 把裂变卡片写完，不能只靠 canvas.cards 事件。
                return loadGeneratedCards().then(() => {
                    if (!cardCount && !State.cards.length) {
                        toast('没能裂变出提示词，换个 Skill 或补充要求试试', 'error');
                        return;
                    }
                    toast('生成并裂变出 ' + (cardCount || State.cards.length) + ' 张卡片');
                    paintSkillStream();
                    scheduleRender();
                });
            });
        }).catch((err) => {
            State._skillStream = null;
            State.skillBusy = false;
            finishSkillTimer();
            if (err && err.name === 'AbortError') {
                toast('已停止生成');
            } else if (err) {
                toast(err.message || 'Skill 生成失败', 'error');
            }
            paintSkillStream();
            scheduleRender();
        }).then(() => {
            State.skillBusy = false;
            finishSkillTimer();
            scheduleRender();
        });
    }

    });
