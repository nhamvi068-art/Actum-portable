/**
 * MagpieSkillCreateEntry — the 「创建技能」 dropdown.
 *
 * Clicking 「创建技能」 used to open the 8-step form directly, then a
 * centered two-card dialog. It is now a **dropdown menu** anchored to
 * the button that opened it, with two entries:
 *
 *   1. AI 对话创建  — the assistant walks the user through it in the
 *                     chat drawer, then saves the skill to disk.
 *   2. 导入已有 Skill — open the creator dialog straight into import
 *                     mode, where an existing SKILL.md (or a whole skill
 *                     folder) can be picked from disk.
 *
 * The 8-step form used to live here too — it has been merged into the
 * 「管理技能」 window, which is now the **only** editor: creating and
 * editing go through the same form, the same validation and the same
 * save path. The dropdown's tip points there.
 *
 * The menu lives in ``document.body`` and is positioned with
 * ``position: fixed``: it has to escape the chat panel's ``overflow:
 * hidden`` and the skill picker's own overlay. The anchor is the button
 * that was clicked, so the menu can sit above or below it depending on
 * the room there is.
 *
 * A plain DOM dropdown — no framework, no build step, the same shape as
 * ``skill-picker.js``.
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
            sparkles: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z"/>',
            library: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
            upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/>',
        };
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (paths[name] || '') + '</svg>';
    }

    // The ways to create a skill.
    const CHOICES = [
        {
            id: 'ai',
            title: 'AI 对话创建',
            desc: '助手在对话栏里一步步问你，生成后直接存进技能库',
            iconName: 'sparkles',
        },
        {
            id: 'manual',
            title: '手动新建',
            desc: '在技能管理窗口里自己写 SKILL.md，和编辑已有技能是同一套表单',
            iconName: 'library',
        },
        {
            id: 'import',
            title: '导入已有 Skill',
            desc: '上传已有的 SKILL.md，直接新建一个技能',
            iconName: 'upload',
        },
    ];

    // The menu element and the button it hangs off.
    let menu = null;
    let anchor = null;

    /* ── Rendering ──────────────────────────────────────────────────── */

    function renderItems() {
        return CHOICES.map((choice) =>
            '<button type="button" class="skce-item" role="menuitem" ' +
            'data-skce-pick="' + esc(choice.id) + '">' +
            '<span class="skce-item__icon">' + icon(choice.iconName, 16) + '</span>' +
            '<span class="skce-item__body">' +
            '<span class="skce-item__title">' + esc(choice.title) + '</span>' +
            '<span class="skce-item__desc">' + esc(choice.desc) + '</span>' +
            '</span>' +
            '<span class="skce-item__go" aria-hidden="true">›</span>' +
            '</button>').join('');
    }

    function build() {
        if (menu) return;
        menu = document.createElement('div');
        menu.className = 'skce-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', '创建技能');
        menu.innerHTML =
            '<div class="skce-menu__items">' + renderItems() + '</div>' +
            '<div class="skce-menu__tip">导入已有的 Skill 包，或者在「管理技能」窗口里手动新建。</div>';
        document.body.appendChild(menu);
        bind();
    }

    /* ── Placement ──────────────────────────────────────────────────── */

    /**
     * Put the menu under the anchor — or above it when the window is
     * too tight below.
     *
     * The menu is ``position: fixed``, so the anchor's viewport rect is
     * exactly what is needed here.
     */
    function place() {
        if (!menu) return;
        // The anchor is gone (the panel closed, the page re-rendered):
        // there is nothing to hang the menu off.
        if (!anchor || !anchor.isConnected) {
            close();
            return;
        }
        const rect = anchor.getBoundingClientRect();
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        const margin = 8;
        const gap = 6;

        // Right-aligned with the anchor: the button is in the top-right
        // corner of the skill panel, so a left-aligned menu would hang
        // off the side of the window.
        let left = rect.right - width;
        left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));

        let top = rect.bottom + gap;
        let up = false;
        if (top + height > window.innerHeight - margin) {
            const above = rect.top - gap - height;
            if (above >= margin) {
                top = above;
                up = true;
            } else {
                // Neither side fits — pin it to the bottom of the window.
                top = Math.max(margin, window.innerHeight - height - margin);
            }
        }

        menu.style.left = Math.round(left) + 'px';
        menu.style.top = Math.round(top) + 'px';
        // The little caret points at the anchor, so it has to flip too.
        menu.classList.toggle('is-up', up);
        menu.classList.toggle('is-down', !up);
    }

    /* ── Events ─────────────────────────────────────────────────────── */

    function onDocumentDown(event) {
        if (!menu) return;
        // The anchor is the button that opened the menu — clicking it
        // again has to toggle the menu, so the outside handler leaves it
        // alone and ``open()`` does the toggling.
        if (anchor && (event.target === anchor || anchor.contains(event.target))) return;
        if (menu.contains(event.target)) return;
        close();
    }

    function onKeydown(event) {
        if (event.key === 'Escape') {
            event.stopPropagation();
            close();
        }
    }

    function onReflow() {
        if (!menu) return;
        place();
    }

    function bind() {
        menu.addEventListener('click', (event) => {
            const pick = event.target.closest('[data-skce-pick]');
            if (!pick) return;
            const id = pick.dataset.skcePick;
            close();
            if (id === 'ai') {
                startAiWizard();
            } else if (id === 'manual') {
                startManual();
            } else if (id === 'import') {
                startImport();
            }
        });
        document.addEventListener('mousedown', onDocumentDown, true);
        document.addEventListener('keydown', onKeydown, true);
        window.addEventListener('resize', onReflow);
        // Capture, so a scroll inside any container also moves the menu.
        window.addEventListener('scroll', onReflow, true);
    }

    function unbind() {
        if (!menu) return;
        document.removeEventListener('mousedown', onDocumentDown, true);
        document.removeEventListener('keydown', onKeydown, true);
        window.removeEventListener('resize', onReflow);
        window.removeEventListener('scroll', onReflow, true);
    }

    /* ── Actions ────────────────────────────────────────────────────── */

    function destroy() {
        if (!menu) return;
        unbind();
        menu.remove();
        menu = null;
        anchor = null;
    }

    function close() {
        destroy();
    }

    /**
     * Open the dropdown under ``options.anchor``.
     *
     * Clicking the same anchor again closes the menu — that is what a
     * dropdown does.
     */
    function open(options) {
        const opts = options || {};
        let target = opts.anchor || null;
        // An element may be passed directly instead of in an options bag.
        if (!target && opts.nodeType === 1) target = opts;
        // No anchor: fall back to the button that is currently focused, or
        // the last one that opened the menu. Without a fallback the menu
        // had nothing to hang off and the button silently did nothing.
        if (!target) {
            const focused = document.activeElement;
            if (focused && focused.isConnected && focused !== document.body) {
                target = focused;
            } else if (anchor && anchor.isConnected) {
                target = anchor;
            }
        }
        if (!target) return;
        if (menu && anchor === target) {
            close();
            return;
        }
        destroy();
        anchor = target;
        build();
        place();
    }

    /**
     * Hand the user over to the chat drawer, where the assistant
     * walks them through creating the skill.
     *
     * The drawer gets a NEW ``skill-creator`` session and the opening
     * question lands in the **input box** — the wizard does NOT send it.
     * The user reads it, edits it if they want, and presses send.
     */
    function startAiWizard() {
        // The drawer has to be open — the wizard IS the conversation.
        const chat = window.MagpieChat;
        if (chat && typeof chat.open === 'function') {
            chat.open();
        }
        const bridge = window.MagpieChatBridge;
        if (bridge && typeof bridge.startSkillWizard === 'function') {
            bridge.startSkillWizard();
        }
        // The wizard writes the skill to disk. The skill list has to
        // show it as soon as the panel opens again.
        if (typeof window.MagpieSkillCreateEntry.onCreated === 'function') {
            window.MagpieSkillCreateEntry.onCreated();
        }
    }

    /**
 * 「手动新建」：打开技能管理窗口的空白编辑态。
 *
 * 创建和编辑走的是同一套表单 —— 没有第二步的「9 步向导」了。那个
 * 向导和管理窗口曾经各写一遍字段规则，两边的 SKILL.md 结构不一样。
 */
    function startManual() {
        const manager = window.MagpieSkillManager;
        if (manager && typeof manager.open === 'function') {
            if (typeof window.MagpieSkillCreateEntry.onCreated === 'function') {
                manager.onCreated = window.MagpieSkillCreateEntry.onCreated;
            }
            manager.open({ new: true });
        }
    }

    function startImport() {
        // 「导入已有 Skill」：直接打开**单页**的导入界面 —— 选文件、
        // 看内容、填名称，全在一屏上，没有分步。名字与描述会从导入的
        // SKILL.md 的 frontmatter 里自动带出来。
        const creator = window.MagpieSkillCreator;
        if (creator && typeof creator.open === 'function') {
            if (typeof window.MagpieSkillCreateEntry.onCreated === 'function') {
                creator.onCreated = window.MagpieSkillCreateEntry.onCreated;
            }
            creator.open({ import: true });
        }
    }
    window.MagpieSkillCreateEntry = {
        open: open,
        close: close,
        // The chat drawer and the picker set this so a new skill shows
        // up in the list without a full reload.
        onCreated: null,
        // Whether the dropdown is on screen — the caller uses it to
        // decide if it has to move the menu out of the way.
        isOpen: function () { return !!menu; },
    };
})(window);
