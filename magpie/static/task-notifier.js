/* ═══════════════════════════════════════════════════════════════════
   Magpie — AI 图库助手的任务提示气泡
   ═══════════════════════════════════════════════════════════════════
   任务在两个地方冒头：画布上的生成进度卡片（``progress-card.js``）和
   左侧工作区的队列面板（``task-queue.js``）。但它们读的是**同一份**
   数据 —— ``window.MagpieTaskQueue.state.tasks`` —— 所以一个监听就够，
   两个地方的任务都会从图库右上角那个 AI 图库助手的小球旁边冒泡。

   这个模块做的事情：

     1. 盯住队列里的任务状态变化。只有「看着它跑起来过」的任务在跑完
        （成功 / 失败 / 取消）时才冒泡 —— 页面刚打开时那一屏历史任务
        不会一次性炸出几十个气泡。
     2. 盯住助手的对话轮次（``chat-stream.js`` 的 ``onTurnFinished``），
        对话失败或回复完成时也冒泡。
     3. 把气泡挂在图库右上角那个 AI 图库助手的小球旁边（``#chatAlerts``，
        在 ``gallery.html`` 里就坐在 ``#chat-trigger`` 旁边），同时在那个
        小球上点一个未读数角标 —— 气泡只活几秒，角标留下来才算不漏。
     4. 点气泡 → 跳到队列里那一条（``MagpieTaskQueue.focusTask``）或者
        跳到对话里那一轮（助手面板 + 滚动 + 高亮）。

   气泡是纯前端的东西，不发任何请求。
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    // How long a bubble stays on screen. A failure deserves more time than
    // a success — the user has to read the reason.
    const DONE_MS = 7000;
    const FAIL_MS = 12000;

    const ICONS = {
        done: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
            'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
        failed: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
            'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
            '<circle cx="12" cy="12" r="9"></circle><path d="M15 9l-6 6M9 9l6 6"></path></svg>',
        cancelled: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
            'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
            '<circle cx="12" cy="12" r="9"></circle><path d="M8 12h8"></path></svg>',
    };

    const state = {
        // The ids of the tasks this browser has seen *running*. Only those
        // are worth a bubble when they stop — otherwise every finished task
        // in the history would pop up the moment the page loads.
        running: new Set(),
        // The turn ids the user has already been told about.
        notifiedTurns: new Set(),
        // The bubble that is on screen right now (the DOM node). Only one
        // bubble lives at a time — a new one replaces the old one.
        current: null,
        // Whether a notification is waiting to be seen. It is a flag, not
        // a counter: only one bubble is ever on screen, and a counter that
        // climbed to "9+" told the user nothing they could act on.
        unread: 0,
    };

    // ── Helpers ─────────────────────────────────────────────────────────

    function host() {
        return document.getElementById('chatAlerts');
    }

    function trigger() {
        return document.getElementById('chat-trigger');
    }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    /** A one-line excerpt of a longer text. */
    function excerpt(text, max) {
        const clean = String(text || '').trim().replace(/\s+/g, ' ');
        if (!clean) return '';
        const limit = max || 48;
        return clean.length > limit ? clean.slice(0, limit) + '…' : clean;
    }

    /**
     * The icon of a bubble.
     *
     * The kind decides the shape: a tick for anything that finished well
     * (a task, a chat reply), a cross for a failure, a bar for a cancel.
     * The chat kinds used to fall through to the failure icon — a reply
     * that arrived fine wore a red cross.
     */
    function iconFor(kind) {
        if (kind === 'done' || kind === 'chat-done') return ICONS.done;
        if (kind === 'cancelled') return ICONS.cancelled;
        return ICONS.failed;
    }

    // ── The unread badge on the assistant's icon ────────────────────────

    /**
     * The badge lives on the assistant's button, so it is created from JS
     * instead of the template — the button already owns its markup.
     */
    function badgeNode() {
        const button = trigger();
        if (!button) return null;
        let node = button.querySelector('.chat-trigger__badge');
        if (!node) {
            node = document.createElement('span');
            node.className = 'chat-trigger__badge';
            node.setAttribute('aria-hidden', 'true');
            button.appendChild(node);
        }
        return node;
    }

    function renderBadge() {
        const node = badgeNode();
        if (!node) return;
        const button = trigger();
        if (state.unread > 0) {
            // Only ONE bubble is on screen at a time, so the badge counts
            // notifications, not bubbles: it is either there or it is not.
            // A number that kept climbing ("9+") said nothing — the user
            // could not act on 9 things at once anyway.
            node.textContent = '1';
            node.classList.add('is-visible');
            // The ready dot and the unread badge share the same corner of
            // the button, so the dot steps aside while the badge is up.
            if (button) button.classList.add('has-alert');
        } else {
            node.textContent = '';
            node.classList.remove('is-visible');
            if (button) button.classList.remove('has-alert');
        }
    }

    function bumpUnread() {
        state.unread = 1;
        renderBadge();
    }

    /**
     * One notification was seen (the user closed it or clicked it).
     * The counter must not go below zero — the same bubble can be
     * dismissed twice (the timer and the click race each other).
     */
    function consumeUnread() {
        if (state.unread <= 0) return;
        state.unread = 0;
        renderBadge();
    }

    // ── The bubble ──────────────────────────────────────────────────────

    /**
     * Show one bubble.
     *
     * ``entry`` is ``{kind, title, text, onClick}``. ``kind`` decides the
     * colour: ``done`` / ``failed`` / ``cancelled`` / ``chat-done`` /
     * ``chat-failed``.
     *
     * Only ONE bubble lives at a time. A new one replaces the old one:
     * the user never has to dismiss anything, and the panel on the right
     * is never buried under a pile of toasts. The badge on the assistant's
     * icon tells them that something arrived while they were away.
     */
    function notify(entry) {
        if (!entry || !entry.title) return;
        // The bubble itself only lives a few seconds. The badge is what
        // makes sure a notification the user missed is not lost for good.
        bumpUnread();
        showBubble(entry);
    }

    /**
     * Remove the bubble that is on screen right now (if any).
     *
     * The new bubble fades in over the old one, so the old one is only
     * removed after its fade-out — otherwise the toast would blink.
     */
    function dropCurrent() {
        const node = state.current;
        if (!node) return;
        state.current = null;
        if (node._magpieTimer) {
            window.clearTimeout(node._magpieTimer);
            node._magpieTimer = null;
        }
        // ``is-leaving`` marks the bubble as on its way out: it is still in
        // the DOM (fading) but it no longer counts as a live notification.
        node.classList.add('is-leaving');
        node.classList.remove('is-visible');
        window.setTimeout(() => {
            if (node.parentNode) node.parentNode.removeChild(node);
        }, 180);
    }

    function showBubble(entry) {
        const container = host();
        if (!container) return;

        // The new bubble replaces the old one.
        dropCurrent();

        const node = document.createElement('div');
        node.className = 'chat-alert chat-alert--' + entry.kind;
        node.setAttribute('role', 'status');
        node.innerHTML =
            '<span class="chat-alert__icon">' + iconFor(entry.kind) + '</span>' +
            '<div class="chat-alert__body">' +
            '<div class="chat-alert__title">' + esc(entry.title) + '</div>' +
            (entry.text ? '<div class="chat-alert__text">' + esc(entry.text) + '</div>' : '') +
            '</div>' +
            '<button class="chat-alert__close" type="button" title="关闭" aria-label="关闭">✕</button>';

        container.appendChild(node);
        state.current = node;

        // The class has to be added in the next frame — otherwise the
        // transition does not run and the bubble simply appears.
        window.requestAnimationFrame(() => {
            node.classList.add('is-visible');
        });

        const ttl = (entry.kind === 'failed' || entry.kind === 'chat-failed') ? FAIL_MS : DONE_MS;
        node._magpieTimer = window.setTimeout(() => dismiss(node), ttl);

        node.addEventListener('click', (event) => {
            if (event.target && event.target.closest('.chat-alert__close')) {
                // The user closed it on purpose — that counts as seen.
                acknowledge(node);
                dismiss(node);
                return;
            }
            acknowledge(node);
            try {
                if (typeof entry.onClick === 'function') entry.onClick();
            } catch (err) {
                console.error('[magpie] 任务提示跳转失败', err);
            }
            dismiss(node);
        });
    }

    /**
     * Mark a bubble as seen — exactly once, no matter how many ways the
     * user gets rid of it.
     */
    function acknowledge(node) {
        if (!node || node._magpieAcked) return;
        node._magpieAcked = true;
        consumeUnread();
    }

    function dismiss(node) {
        if (!node) return;
        if (node._magpieTimer) {
            window.clearTimeout(node._magpieTimer);
            node._magpieTimer = null;
        }
        // ``is-leaving`` marks the bubble as on its way out: it is still in
        // the DOM (fading) but it no longer counts as a live notification.
        node.classList.add('is-leaving');
        node.classList.remove('is-visible');
        window.setTimeout(() => {
            if (node.parentNode) node.parentNode.removeChild(node);
            if (state.current === node) state.current = null;
        }, 180);
    }
    // ── The tasks (canvas + queue) ──────────────────────────────────────

    function taskNotice(task) {
        const status = task.status || '';
        const prompt = excerpt(task.prompt, 42);
        const model = task.model ? ' · ' + task.model : '';

        if (status === 'failed') {
            return {
                kind: 'failed',
                title: '任务失败',
                text: excerpt(task.error, 60) || (prompt + model),
                onClick: () => jumpToQueue(task),
            };
        }
        if (status === 'cancelled') {
            return {
                kind: 'cancelled',
                title: '任务已取消',
                text: prompt + model,
                onClick: () => jumpToQueue(task),
            };
        }
        return {
            kind: 'done',
            title: '任务完成',
            text: prompt + model,
            onClick: () => jumpToQueue(task),
        };
    }

    /**
     * Scan the queue for tasks that just stopped.
     *
     * The queue keeps the *whole* list, not just the visible one, so a
     * task that finished while the user was looking at another tab is
     * caught here too.
     *
     * ``detail.replayed`` says the change came from the server's history
     * buffer instead of from something that just happened. A reload
     * replays the whole task history, and every old task in it would
     * otherwise pop a bubble — so a replayed frame never notifies.
     *
     * A replayed frame still *seeds* the running tasks: a task that was
     * already running when the page opened has to be watched, otherwise
     * its completion (a live event) would go unnoticed.
     */
    function scanTasks(name, detail) {
        const queue = window.MagpieTaskQueue;
        if (!queue || !queue.state) return;
        const replayed = !!(detail && detail.replayed);
        const tasks = queue.state.tasks || [];

        const alive = new Set();
        tasks.forEach((task) => {
            if (!task || !task.id) return;
            alive.add(task.id);
            const status = task.status || 'pending';
            if (status === 'pending' || status === 'processing') {
                // Still running — remember it, so we know it *was* running
                // when it stops.
                state.running.add(task.id);
                return;
            }
            if (!state.running.has(task.id)) return;
            // It was running and now it is not — that is worth a bubble.
            state.running.delete(task.id);
            // A task that finished long ago (the frame came from the
            // history buffer) is not news — the user has seen it.
            if (replayed) return;
            notify(taskNotice(task));
        });

        // Forget the tasks that are gone from the queue.
        state.running.forEach((id) => {
            if (!alive.has(id)) state.running.delete(id);
        });
    }

    /** Open the queue and point at the row of this task. */
    function jumpToQueue(task) {
        if (!task || !task.id) return;
        if (typeof window.switchWorkspaceTab === 'function') {
            window.switchWorkspaceTab('queue');
        }
        const queue = window.MagpieTaskQueue;
        if (queue && typeof queue.focusTask === 'function') {
            queue.focusTask(task.id);
        }
    }

    // ── The assistant's own turns ───────────────────────────────────────

    /**
     * A turn of the assistant's conversation finished (or failed).
     *
     * The stream hands the turn over — ``chat-stream.js`` calls this when
     * a turn reaches ``done`` or ``error``.
     */
    function notifyTurn(turn) {
        if (!turn || !turn.turnId) return;
        if (state.notifiedTurns.has(turn.turnId)) return;
        state.notifiedTurns.add(turn.turnId);
        // Keep the set from growing forever in a long session.
        if (state.notifiedTurns.size > 200) {
            const oldest = state.notifiedTurns.values().next().value;
            state.notifiedTurns.delete(oldest);
        }

        if (turn.status === 'error') {
            notify({
                kind: 'chat-failed',
                title: '助手对话失败',
                text: excerpt(turn.error, 60) || '生成失败',
                onClick: () => jumpToTurn(turn.turnId),
            });
            return;
        }
        notify({
            kind: 'chat-done',
            title: '助手已回复',
            text: excerpt(turn.text, 46),
            onClick: () => jumpToTurn(turn.turnId),
        });
    }

    /** Open the assistant panel and scroll to that turn. */
    function jumpToTurn(turnId) {
        if (typeof window.openChatPanel === 'function') {
            window.openChatPanel();
        }
        // The panel slides in and the message is fetched from the server —
        // the turn's DOM node can take a moment to show up, so the lookup
        // is retried a couple of times before giving up.
        let attempts = 0;
        const locate = () => {
            const node = document.querySelector(
                '.chat-msg-assistant[data-turn-id="' + turnId + '"]');
            if (!node) {
                if (attempts++ < 12) {
                    window.setTimeout(locate, 220);
                    return;
                }
                return;
            }
            node.scrollIntoView({ behavior: 'smooth', block: 'center' });
            node.classList.add('chat-msg--flash');
            window.setTimeout(() => node.classList.remove('chat-msg--flash'), 2400);
        };
        window.setTimeout(locate, 320);
    }

    // ── Bootstrapping ───────────────────────────────────────────────────

    function init() {
        const queue = window.MagpieTaskQueue;
        if (queue && typeof queue.onTasksChanged === 'function') {
            queue.onTasksChanged(scanTasks);
        }

        // Clicking the assistant icon opens the panel — but a bubble that
        // is sitting under the icon must not swallow the click.
        const button = trigger();
        if (button) {
            button.addEventListener('click', () => {
                // The panel is open now, so the bubbles would cover the
                // first messages — clear them. The user has seen them.
                clearAll();
            }, true);
        }
    }

    function clearAll() {
        const container = host();
        if (container) {
            Array.prototype.forEach.call(container.querySelectorAll('.chat-alert'), (node) => {
                if (node._magpieTimer) window.clearTimeout(node._magpieTimer);
                if (node.parentNode) node.parentNode.removeChild(node);
            });
        }
        state.current = null;
        state.unread = 0;
        renderBadge();
    }

    function boot() {
        init();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }

    window.MagpieTaskNotifier = {
        notify: notify,
        notifyTurn: notifyTurn,
        scanTasks: scanTasks,
        clearAll: clearAll,
        unreadCount: () => state.unread,
    };
})();
