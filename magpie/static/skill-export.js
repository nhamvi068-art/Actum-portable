/**
 * MagpieSkillExport — the 「导出技能」 dialog.
 *
 * 技能管理窗口只有「导入」，没有「导出」—— 技能写得再好，却没法带走。
 * 这个对话框补上另一半：把技能打包成 zip 存到磁盘。
 *
 * ── 为什么要有这个对话框，而不是直接点一下就下载 ────────────────
 *
 * 直接下载当然快，但用户在这之前得先知道自己要导出什么。这里列
 * 出**每个技能一行**，写清楚它是什么、有几个文件、多大，勾选之后
 * 再打包 —— 导出的是「我挑的那几个」，而不是「当前打开的那个」。
 *
 * 打包在服务端做（``GET /api/skills/{name}/export``）：技能目录在服
 * 务器的磁盘上，前端拿不到那些脚本文件，而且服务端已经有路径白名
 * 单，打包与解包共用一套规则。
 *
 * 一次可以选多个技能 —— 它们会打成**各自的** zip（每个技能一个
 * 文件），而不是塞进一个大包里。理由：技能包的格式本来就是「一个
 * 技能一个目录」，塞在一起反而要再解一层。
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
            close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
            download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>',
            file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
            check: '<path d="M20 6 9 17l-5-5"/>',
        };
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (paths[name] || '') + '</svg>';
    }

    const STATE = {
        open: false,
        busy: false,
        error: '',
        // The skills on offer — ``[{name, displayName, description, fileCount}]``.
        skills: [],
        // The names the user ticked.
        picked: [],
        // The skill that was open when the dialog was opened — it is
        // ticked by default, so the common case is one click.
        preselect: '',
    };

    let overlay = null;
    // The parts of the dialog that get re-rendered. They are kept as
    // node references instead of being looked up by selector on every
    // render — the frame is built once, and only the list and the
    // footer change.
    let parts = { body: null, list: null, foot: null, error: null };

    function store() {
        return window.MagpieSkillStore || null;
    }

    function toast(message, kind) {
        const manager = window.MagpieSkillManager;
        if (manager && typeof manager.toast === 'function') {
            manager.toast(message, kind);
            return;
        }
        if (typeof window.MagpieSkillCreator?.toast === 'function') {
            window.MagpieSkillCreator.toast(message, kind);
        }
    }

    /** The label a skill is shown under. */
    function label(skill) {
        if (!skill) return '';
        return skill.displayName || skill.title || skill.name || '';
    }

    /* ── Rendering ──────────────────────────────────────────────────── */

    function render() {
        if (!overlay || !parts.list) return;

        if (!STATE.skills.length) {
            parts.list.innerHTML =
                '<div class="ske__empty">技能库里还没有技能。</div>';
        } else {
            parts.list.innerHTML = '<div class="ske__list">' +
                STATE.skills.map((skill) => {
                    const on = STATE.picked.indexOf(skill.name) >= 0;
                    return '<label class="ske__row' + (on ? ' is-on' : '') +
                        '" data-ske-row="' + esc(skill.name) + '">' +
                        '<input type="checkbox" class="ske__check"' +
                        (on ? ' checked' : '') +
                        ' data-ske-check="' + esc(skill.name) + '" />' +
                        '<span class="ske__mark" aria-hidden="true">' +
                        (on ? icon('check', 12) : '') + '</span>' +
                        '<span class="ske__info">' +
                        '<span class="ske__name">' +
                        esc(label(skill)) + '</span>' +
                        '<span class="ske__id">/' + esc(skill.name) + '</span>' +
                        '</span>' +
                        '<span class="ske__meta">' +
                        (skill.fileCount || 0) + ' 个文件</span>' +
                        '</label>';
                }).join('') +
                '</div>';
        }

        if (parts.foot) {
            parts.foot.innerHTML =
                '<span class="ske__hint">每个技能会存成一个独立的 .zip 文件</span>' +
                '<span class="skd__spacer"></span>' +
                '<button type="button" class="skd__btn" data-ske-close>取消</button>' +
                '<button type="button" class="skd__btn skd__btn--primary" ' +
                'data-ske-export' + (STATE.picked.length ? '' : ' disabled') + '>' +
                (STATE.busy
                    ? '导出中…'
                    : (STATE.picked.length
                        ? '导出 ' + STATE.picked.length + ' 个技能'
                        : '导出')) +
                '</button>';
        }

        if (parts.error) {
            parts.error.textContent = STATE.error || '';
            parts.error.style.display = STATE.error ? 'block' : 'none';
        }
    }

    /* ── The dialog shell ───────────────────────────────────────────── */

    /**
     * Build the dialog.
     *
     * The skeleton is made of real elements rather than one big
     * ``innerHTML`` string: the parts that change (the skill list, the
     * footer) are filled in with markup, but the frame itself is built
     * once and kept — so there is exactly one place that knows where
     * each part lives.
     */
    function build() {
        if (overlay) return;

        overlay = document.createElement('div');
        overlay.className = 'skd-overlay';

        const dialog = document.createElement('div');
        dialog.className = 'skd';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', '导出技能');

        // ── 标题栏 ────────────────────────────────────────────
        const head = document.createElement('div');
        head.className = 'skd__head';
        const title = document.createElement('span');
        title.className = 'skd__title';
        title.textContent = '导出技能';
        const spacer = document.createElement('span');
        spacer.className = 'skd__spacer';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'skd__close';
        closeBtn.setAttribute('data-ske-close', '');
        closeBtn.setAttribute('title', '关闭');
        closeBtn.setAttribute('aria-label', '关闭');
        closeBtn.innerHTML = icon('close', 15);
        head.appendChild(title);
        head.appendChild(spacer);
        head.appendChild(closeBtn);

        // ── 主体 ──────────────────────────────────────────────
        const main = document.createElement('div');
        main.className = 'skd__main skd__main--flat';
        const body = document.createElement('div');
        body.className = 'skd__body';
        const error = document.createElement('div');
        error.className = 'skd__error';
        error.setAttribute('data-ske-error', '');
        error.style.display = 'none';
        const list = document.createElement('div');
        list.setAttribute('data-ske-body', '');
        body.appendChild(error);
        body.appendChild(list);
        main.appendChild(body);

        // ── 底栏 ──────────────────────────────────────────────
        const foot = document.createElement('div');
        foot.className = 'skd__foot';
        foot.setAttribute('data-ske-foot', '');

        dialog.appendChild(head);
        dialog.appendChild(main);
        dialog.appendChild(foot);
        overlay.appendChild(dialog);

        parts = { body: body, list: list, foot: foot, error: error };
        document.body.appendChild(overlay);
        bind(overlay);
    }

    function destroy() {
        if (overlay) overlay.remove();
        overlay = null;
        parts = { body: null, list: null, foot: null, error: null };
        STATE.open = false;
        STATE.busy = false;
    }

    function close() {
        destroy();
    }

    /**
     * Open the dialog.
     *
     * ``options.name`` ticks that skill by default — the one the user was
     * looking at when they asked to export.
     */
    async function open(options) {
        const opts = options || {};
        STATE.preselect = opts.name || '';
        STATE.error = '';
        STATE.busy = false;
        build();
        STATE.open = true;
        render();

        const s = store();
        if (!s) {
            STATE.error = '技能库还没加载。';
            render();
            return;
        }
        try {
            const skills = await s.list();
            STATE.skills = (skills || []).map((item) => ({
                name: item.name,
                displayName: item.displayName || '',
                title: item.title || '',
                description: item.description || '',
                fileCount: item.fileCount || 0,
            }));
        } catch (err) {
            STATE.skills = [];
            STATE.error = err.message || '技能列表读取失败';
        }
        // The skill that was open is ticked by default — exporting the
        // thing you are looking at should be one click, not a hunt.
        STATE.picked = STATE.preselect
            ? [STATE.preselect]
            : (STATE.skills.length ? [STATE.skills[0].name] : []);
        render();
    }

    /* ── Exporting ──────────────────────────────────────────────────── */

    /** Save a blob under ``filename``. */
    function downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        // Give the browser a moment to start the download before the URL
        // is released.
        setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
    }

    async function exportPicked() {
        const s = store();
        if (!s) return;
        const names = (STATE.picked || []).slice();
        if (!names.length) {
            STATE.error = '先选一个要导出的技能。';
            render();
            return;
        }
        STATE.busy = true;
        STATE.error = '';
        render();
        try {
            for (const name of names) {
                const blob = await s.exportSkill(name);
                downloadBlob(blob, name + '.zip');
                // The browser only allows a few downloads in a row without
                // asking, so the ones in between wait a tick.
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
            STATE.busy = false;
            close();
            toast('已导出 ' + names.length + ' 个技能。');
        } catch (err) {
            STATE.busy = false;
            STATE.error = err.message || '导出失败';
            render();
        }
    }

    /* ── Events ─────────────────────────────────────────────────────── */

    function togglePick(name) {
        const index = (STATE.picked || []).indexOf(name);
        if (index >= 0) {
            STATE.picked = STATE.picked.filter((item) => item !== name);
        } else {
            STATE.picked = STATE.picked.concat([name]);
        }
    }

    function bind(root) {
        root.addEventListener('click', (event) => {
            if (event.target.closest('[data-ske-close]')) {
                close();
                return;
            }
            if (event.target.closest('[data-ske-export]')) {
                exportPicked();
                return;
            }
            // The whole row is a click target — the checkbox is tiny and
            // hunting for it is annoying.
            const row = event.target.closest('[data-ske-row]');
            if (row && !event.target.closest('[data-ske-check]')) {
                togglePick(row.dataset.skeRow);
                render();
            }
        });

        root.addEventListener('change', (event) => {
            const check = event.target.closest('[data-ske-check]');
            if (!check) return;
            togglePick(check.dataset.skeCheck);
            render();
        });

        root.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.stopPropagation();
                close();
            }
        });
    }

    window.MagpieSkillExport = {
        open: open,
        close: close,
        // The dialog's state — the same shape the manager exposes.
        state: STATE,
    };
})(window);
