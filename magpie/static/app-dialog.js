/* ═══════════════════════════════════════════════════════════════════
   Magpie — 通用询问对话框（confirm / ask）
   ═══════════════════════════════════════════════════════════════════

   这个应用跑在 webview 里（桌面端是 pywebview，Windows 下是 Edge
   WebView2）。Chromium 的**原生模态弹窗**在这里不可用：

     • ``window.confirm()`` 可能**永远不返回** —— 代码停在那一行，
       后面什么都不发生，用户看到的是「点了没反应」；
     • ``window.prompt()`` 直接返回**空串** —— 同样卡住，只是看起来
       像「什么都没输就关了」。

   项目里早有对策：``skill-prompt.js`` 用真实 DOM 画了一个对话框，
   挂在 ``window.MagpiePrompt`` 上。它自己的注释写得很清楚。

   这个模块是那套对话框的**统一入口**，把两件事收在一处：

     1. 业务代码只管问问题，不用关心 webview 的这些坑；
     2. ``MagpiePrompt`` 没加载时**降级**而不是抛错 —— 拿不到对话框
        的地方至少不会把整个模块的初始化打断。

   刻意**不**在这里退回原生 ``confirm`` / ``prompt`` —— 那正是要消
   灭的东西；确认框拿不到时，宁可**直接放行**（删除照做）或**返回
   null**（新建取消），也不要卡住不动。

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function (window) {
    'use strict';

    /**
     * The dialog implementation, if it is on the page.
     *
     * It is resolved **lazily** — on every call, not once at load time
     * — so the load order between this module and ``skill-prompt.js``
     * does not matter. That matters because ``gallery.html`` pulls the
     * panels in before the dialog script.
     *
     * @returns {object|null}
     */
    function dialog() {
        const p = window.MagpiePrompt;
        if (!p) return null;
        return typeof p.confirm === 'function' || typeof p.ask === 'function'
            ? p
            : null;
    }

    /**
     * Ask a yes/no question.
     *
     * @param {string} message  The question.
     * @param {object} [options]  { body, okText, cancelText, danger }
     * @returns {Promise<boolean>}  True for yes, false for no.
     */
    function confirm(message, options) {
        const p = dialog();
        if (!p || typeof p.confirm !== 'function') {
            // No dialog available — do not block the user. The action
            // proceeds; a missing confirmation is better than a dead
            // button.
            return Promise.resolve(true);
        }
        return Promise.resolve(p.confirm(message, options))
            .then((ok) => !!ok)
            .catch(() => false);
    }

    /** Two explicit actions; dismissal (including a missing dialog) is always null. */
    function choose(message, options) {
        const p = dialog();
        if (!p || typeof p.show !== 'function') return Promise.resolve(null);
        return p.show({ ...options, kind: 'choice', title: message });
    }

    /**
     * Ask for a line of text.
     *
     * @param {string} message  The prompt above the input.
     * @param {string} [value]  The initial value.
     * @param {string} [placeholder]  Grey hint inside the empty input.
     * @returns {Promise<string|null>}  The typed text, or null on cancel.
     */
    function ask(message, value, placeholder) {
        const p = dialog();
        if (!p || typeof p.ask !== 'function') {
            return Promise.resolve(null);
        }
        return Promise.resolve(p.ask(message, value, placeholder))
            .then((text) => (text == null ? null : String(text)))
            .catch(() => null);
    }

    window.MagpieDialog = {
        confirm: confirm,
        choose: choose,
        ask: ask,
    };
})(window);
