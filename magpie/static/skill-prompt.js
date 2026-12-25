/**
 * MagpiePrompt — 技能管理用的通用对话框。
 *
 * ── 为什么不用原生弹窗 ──────────────────────────────────────────────
 *
 * ``window.prompt`` / ``window.confirm`` 在这个应用里**不可靠**：
 * 它跑在 webview 里，Chromium 的模态弹窗被禁用 —— ``prompt()`` 直接
 * 返回空串，``confirm()`` 可能永远不返回。
 *
 * 后果很具体：
 *
 *   - 技能窗口的「添加文件」点下去**毫无反应**（prompt 返回空串，
 *     函数直接 return）。
 *   - 切换技能时那个「有未保存的修改」的确认框不弹，改动直接被丢弃。
 *   - 删除技能的确认框不弹，技能**直接被删掉**。
 *
 * 所以这里用真实的 DOM 对话框，接口和 ``window.prompt`` 一样
 * （取消时 resolve ``null``），调用方读起来不用改。
 *
 * 三种形态：
 *
 *   ask()      一行文本（重命名、加文件）
 *   askText()  多行文本
 *   confirm()  是 / 否
 *
 * 它是纯 DOM —— 不依赖技能的其它模块，所以任何页面都能用。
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

    /** The dialog currently on screen, if any. */
    let current = null;

    /**
     * Open a dialog and resolve with its result.
     *
     * ``options.kind`` decides the shape:
     *
     *   'text'    one line, resolves with the string (or null)
     *   'area'    a textarea, resolves with the string (or null)
     *   'confirm' yes/no, resolves with true / false
     *   'choice'  primary / secondary / cancel, resolves with 'ok' / 'secondary' / null
     *
     * @param {object} options
     * @returns {Promise<string|boolean|null>}
     */
    function show(options) {
        const opts = options || {};
        const kind = opts.kind || 'text';

        // A second dialog while one is open replaces the first — the old
        // one resolves as cancelled so its caller does not hang.
        if (current) current.cancel();

        return new Promise((resolve) => {
            const backdrop = document.createElement('div');
            backdrop.className = 'skp-prompt';
            const isChoice = kind === 'choice';
            const isConfirm = kind === 'confirm' || isChoice;
            const isArea = kind === 'area';

            // The field: a textarea for 「多行」, a one-line input for
            // 「一行」, nothing at all for a yes/no question.
            let field = '';
            if (isArea) {
                field = '<textarea class="skp-prompt__input skp-prompt__input--area" ' +
                    'placeholder="' + esc(opts.placeholder || '') + '" ' +
                    'spellcheck="false"></textarea>';
            } else if (!isConfirm) {
                field = '<input type="text" class="skp-prompt__input" ' +
                    'placeholder="' + esc(opts.placeholder || '') + '" ' +
                    'spellcheck="false" />';
            }

            backdrop.innerHTML =
                '<div class="skp-prompt__box' +
                (isConfirm ? ' skp-prompt__box--confirm' : '') + '" ' +
                'role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">' +
                '<div class="skp-prompt__title">' + esc(opts.title || '') + '</div>' +
                (opts.body
                    ? '<div class="skp-prompt__body">' + esc(opts.body) + '</div>'
                    : '') +
                field +
                '<div class="skp-prompt__actions">' +
                '<button type="button" class="sk-btn" data-prompt-cancel>' +
                esc(opts.cancelText || '取消') + '</button>' +
                (isChoice
                    ? '<button type="button" class="sk-btn" data-prompt-secondary>' +
                      esc(opts.secondaryText) + '</button>'
                    : '') +
                '<button type="button" class="sk-btn' +
                (opts.danger ? ' sk-btn--danger' : ' sk-btn--primary') +
                '" data-prompt-ok>' + esc(opts.okText || '确定') + '</button>' +
                '</div>' +
                '</div>';
            document.body.appendChild(backdrop);

            const input = backdrop.querySelector('.skp-prompt__input');

            let settled = false;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                document.removeEventListener('keydown', onKeydown, true);
                backdrop.remove();
                current = null;
                resolve(result);
            };

            const ok = () => {
                if (isConfirm) {
                    finish(isChoice ? 'ok' : true);
                    return;
                }
                const value = input ? input.value : '';
                // An empty answer is the same as cancelling — the caller
                // does not have to special-case it.
                if (!value.trim()) {
                    finish(null);
                    return;
                }
                finish(value);
            };
            const cancel = () => finish(kind === 'confirm' ? false : null);

            function onKeydown(event) {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    cancel();
                    return;
                }
                if (event.key !== 'Enter') return;
                // Respect the focused action, including Cancel and the secondary choice.
                if (event.target && event.target.tagName === 'BUTTON' &&
                    backdrop.contains(event.target)) {
                    event.stopPropagation();
                    return;
                }
                // In a textarea Enter is a newline — Shift+Enter submits.
                if (isArea && !event.shiftKey) return;
                event.preventDefault();
                event.stopPropagation();
                ok();
            }

            backdrop.addEventListener('mousedown', (event) => {
                // Clicking the backdrop (but not the box) cancels.
                if (event.target === backdrop) cancel();
            });
            backdrop.querySelector('[data-prompt-ok]')
                .addEventListener('click', ok);
            backdrop.querySelector('[data-prompt-cancel]')
                .addEventListener('click', cancel);
            if (isChoice) {
                backdrop.querySelector('[data-prompt-secondary]')
                    .addEventListener('click', () => finish('secondary'));
            }
            document.addEventListener('keydown', onKeydown, true);

            current = { cancel: cancel };
            if (input) {
                input.value = opts.value || '';
                input.focus();
                // Put the caret at the end so typing appends to the
                // existing value instead of replacing it.
                try { input.setSelectionRange(input.value.length, input.value.length); }
                catch (_err) { /* noop */ }
            } else {
                // A confirm dialog has no field — focus the OK button so
                // Enter answers it.
                const okBtn = backdrop.querySelector('[data-prompt-ok]');
                if (okBtn) okBtn.focus();
            }
        });
    }

    /**
     * Ask the user for a line of text.
     *
     * @param {string} message  The prompt above the input.
     * @param {string} value    The initial value.
     * @param {string} placeholder  Grey hint shown in the empty input.
     * @returns {Promise<string|null>}  The typed text, or null on cancel.
     */
    function ask(message, value, placeholder) {
        return show({
            kind: 'text',
            title: message,
            value: value || '',
            placeholder: placeholder || '',
        });
    }

    /**
     * Ask the user for a block of text.
     *
     * @param {string} message
     * @param {string} value
     * @param {string} placeholder
     * @returns {Promise<string|null>}
     */
    function askText(message, value, placeholder) {
        return show({
            kind: 'area',
            title: message,
            value: value || '',
            placeholder: placeholder || '',
        });
    }

    /**
     * Ask the user a yes/no question.
     *
     * Resolves ``true`` for yes and ``false`` for no — so it can be used
     * directly as the condition.
     *
     * @param {string} message
     * @param {object} options  { body, okText, cancelText, danger }
     * @returns {Promise<boolean>}
     */
    function confirm(message, options) {
        const opts = options || {};
        return show({
            kind: 'confirm',
            title: message,
            body: opts.body || '',
            okText: opts.okText || '确定',
            cancelText: opts.cancelText || '取消',
            danger: !!opts.danger,
        });
    }

    window.MagpiePrompt = {
        ask: ask,
        askText: askText,
        confirm: confirm,
        show: show,
    };
})(window);
