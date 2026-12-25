/* ═══════════════════════════════════════════════════════════════════
   Magpie — AI Task Queue panel
   Ported from OpenTu 1.1.29:
     • TaskQueuePanel.tsx      → .tq-panel filters + batch actions + list
     • TaskItem.tsx            → .tq-item status / meta / actions
     • VirtualTaskList.tsx     → .tq-vlist virtualised rendering
     • task-queue-service.ts   → task events + lifecycle
     • useTaskQueue.ts         → incremental store updates
     • TASK_CONSTANTS.ts       → 5s poll interval, 100 retained tasks

   Unlike OpenTu (IndexedDB in the browser), Magpie keeps the queue on the
   server (``/api/tasks``) and subscribes to a Server-Sent Events stream
   (``/api/tasks/stream``) that mirrors OpenTu's RxJS ``taskUpdates$``.
   API keys never reach this file.

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    // ── Constants (OpenTu parity) ────────────────────────────────────

    // OpenTu TASK_CONSTANTS.ts UPDATE_INTERVALS.STATUS_POLL
    const STATUS_POLL_INTERVAL = 5000;
    // OpenVu VirtualTaskList.tsx VIRTUALIZATION_THRESHOLD
    const VIRTUALIZATION_THRESHOLD = 20;
    // OpenVu VirtualTaskList.tsx OVERSCAN_COUNT
    //
    // OpenTu's rows have a fixed height, so it can compute the scroll
    // offset from the row index alone. Magpie's rows do **not** have a
    // fixed height: the prompt may take one line or two, and a card may
    // carry an error block or a progress bar, so the height of a card is
    // decided by its content.
    //
    // The height is therefore *measured*: the rows that are painted are
    // measured and remembered (see ``QueueState.rowHeights``), and the
    // geometry of the list is computed from those measurements. The rows
    // that were never painted are assumed to have the average of the
    // ones that were — the estimate gets better the more of the list the
    // user has scrolled through.
    //
    // The *gap* is the only fixed number left: the rows are laid out by
    // a column flex container (``.tq-vlist__rows``) with an 8px gap, so
    // row ``n`` starts at ``sum(h_i + 8)`` pixels.
    //
    // Getting this wrong is not a cosmetic bug. The two spacers that
    // give the scrollbar its height are computed from the geometry, so
    // an estimate that is even a few pixels off per row adds up: after a
    // few dozen rows the spacers are hundreds of pixels off, the
    // virtual window is painted at the wrong offset and everything
    // below the first screen is **blank**.
    //
    // The rows also keep ``flex-shrink: 0`` in the CSS — without that,
    // the row is a flex item and the column squeezes it down to a
    // sliver.
    const TASK_ITEM_GAP = 8;
    // The height assumed for a row that was never painted.
    const DEFAULT_ROW_HEIGHT = 96;
    const OVERSCAN_COUNT = 3;

    const STATUS_LABELS = {
        pending: '排队中',
        processing: '生成中',
        completed: '已完成',
        failed: '失败',
        cancelled: '已取消',
    };

    // OpenTu TaskItem.tsx getStatusLabel() — PENDING and PROCESSING share
    // the same label so a queued task reads as "处理中" like upstream.
    const TASK_ITEM_STATUS_LABELS = {
        pending: '处理中',
        processing: '处理中',
        completed: '已完成',
        failed: '失败',
        cancelled: '已取消',
    };

    const PHASE_LABELS = {
        submitting: '提交中',
        polling: '等待结果',
        downloading: '下载中',
    };

    const TYPE_LABELS = {
        image: '图像',
        text: '文本',
        video: '视频',
        audio: '音频',
    };

    // The separator between the parts of the details row — OpenTu writes
    // a middle dot there (TaskItem.tsx:837).
    const MIDDOT = '·';

    // The progress of a running task is calculated in ``task-progress.js``
    // — the same module the gallery card reads, so the queue and the
    // canvas always show the same number.
    const Progress = window.MagpieTaskProgress;

    // OpenTu TaskQueuePanel.tsx tabs
    const TABS = [
        { key: 'all', label: '全部' },
        { key: 'active', label: '生成中' },
        { key: 'failed', label: '失败' },
        { key: 'completed', label: '已完成' },
        { key: 'archived', label: '历史' },
    ];

    const ACTIVE_STATUSES = ['pending', 'processing'];
    const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];
    const RETRYABLE_STATUSES = ['failed', 'cancelled'];

    // OpenTu TaskEvent (packages/drawnix/src/types/task.types.ts:36-46)
    const EVENT_TYPES = {
        taskCreated: 'taskCreated',
        taskUpdated: 'taskUpdated',
        taskDeleted: 'taskDeleted',
        taskSynced: 'taskSynced',
        taskRejected: 'taskRejected',
        taskStatus: 'taskStatus',
        taskCompleted: 'taskCompleted',
        taskFailed: 'taskFailed',
    };

    // ── Icons (TDesign, exactly as OpenTu renders them) ───────────────
    //
    // The path data is taken verbatim from `tdesign-icons-react` — the same
    // package OpenTu's TaskItem.tsx imports — so the queue looks identical.

    const ICON_PATHS = {
        download: 'M13 3v9.59l3.5-3.5 1.41 1.41L12 16.41 6.09 10.5 7.5 9.09l3.5 3.5V3h2zM4.5 14v5h15v-5h2v7h-19v-7h2z',
        copy: 'M2 2h13v5.5h-2V4H4v9h3.5v2H2V2zm7 7h13v13H9V9zm2 2v9h9v-9h-9z',
        edit: 'M15.75 2.95a2 2 0 012.83 0l2.47 2.47a2 2 0 010 2.83l-11.9 11.9-6.37 1.07 1.07-6.38 11.9-11.9zM15.52 6l2.47 2.48 1.65-1.64-2.48-2.48L15.52 6zm1.06 3.9l-2.47-2.48-8.39 8.38-.5 2.98 2.98-.5 8.38-8.39z',
        refresh: 'M20.5 5.83A10.49 10.49 0 001.56 10.9l-.1.99 1.98.2.1-.99a8.5 8.5 0 0115.67-3.6H15.5v2h7v-7h-2v3.33zm.06 6.07l-.1 1a8.5 8.5 0 01-15.67 3.6H8.5v-2h-7v7h2v-3.33a10.48 10.48 0 0018.94-5.07l.1-.99-1.98-.2z',
        delete: 'M7.5 1h9v3H22v2h-2.03l-.5 17H4.53l-.5-17H2V4h5.5V1zm2 3h5V3h-5v1zM6.03 6l.44 15h11.06l.44-15H6.03zM13 8v11h-2V8h2z',
        user: 'M12 4a3.5 3.5 0 100 7 3.5 3.5 0 000-7zM6.5 7.5a5.5 5.5 0 1111 0 5.5 5.5 0 01-11 0zM3 19a5 5 0 015-5h8a5 5 0 015 5v3H3v-3zm5-3a3 3 0 00-3 3v1h14v-1a3 3 0 00-3-3H8z',
        'arrow-up-circle': 'M12 3a9 9 0 100 18 9 9 0 000-18zM1 12a11 11 0 1122 0 11 11 0 01-22 0zm11-5.91l5.41 5.41L16 12.91l-3-3v7.59h-2V9.91l-3 3-1.41-1.41L12 6.09z',
        'close-circle': 'M12 21a9 9 0 100-18 9 9 0 000 18zm11-9a11 11 0 11-22 0 11 11 0 0122 0zM7.4 15.18L10.6 12 7.4 8.82 8.82 7.4 12 10.6l3.18-3.19 1.42 1.42L13.4 12l3.19 3.18-1.42 1.42L12 13.4 8.82 16.6 7.4 15.18z',
        image: 'M2 2h20v20H2V2zm2 18h13.59L9 11.41l-5 5V20zm16-.41V4H4v9.59l5-5 11 11zM15.55 7a1 1 0 100 2 1 1 0 000-2zm-3 1a3 3 0 116 0 3 3 0 01-6 0z',
        video: 'M2 2h20v20H2V2zm2 2v16h16V4H4zm4 2.37L17.75 12 8 17.63V6.37zm2 3.46v4.34L13.75 12 10 9.83z',
        music: 'M20 2.91V18a3 3 0 11-2-2.83V10.1l-10 .83V19a3 3 0 11-2-2.83V4.08l14-1.17zM6 19a1 1 0 10-2 0 1 1 0 002 0zM8 8.91l10-.83v-3L8 5.93v3zM18 18a1 1 0 10-2 0 1 1 0 002 0z',
        search: 'M15.1 5.9a6.5 6.5 0 10-9.2 9.2 6.5 6.5 0 009.2-9.2zM4.49 4.5a8.5 8.5 0 0112.69 11.27l5.34 5.35-1.41 1.41-5.35-5.34A8.5 8.5 0 014.5 4.49z',
        'check-double': 'M17.66 7.17l-5.3 5.3-1.42-1.41 5.3-5.3 1.42 1.41zm5.65 0l-10.6 10.6-6.37-6.36L7.76 10l4.95 4.95 9.19-9.2 1.41 1.42zM2.11 10l4.94 4.95.35-.35L8.82 16l-1.77 1.77L.69 11.4 2.1 10z',
        'pause-circle': 'M12 3a9 9 0 100 18 9 9 0 000-18zM1 12a11 11 0 1122 0 11 11 0 01-22 0zM13 7h3v10h-3V7zM8 7h3v10H8V7z',
        'cloud-upload': 'M4.6 6.28a7.5 7.5 0 0114.8 0 6.5 6.5 0 011.06 12.01l-.9.46-.9-1.78.88-.46a4.5 4.5 0 00-1.23-8.44l-.77-.14-.05-.78a5.5 5.5 0 00-10.98 0l-.05.78-.77.14a4.5 4.5 0 00-1.23 8.44l.89.46-.91 1.78-.9-.46a6.5 6.5 0 011.06-12zm7.4 3.3L17.41 15 16 16.41l-3-3V23h-2v-9.59l-3 3L6.59 15 12 9.59z',
        filter: 'M2.57 3h18.86l-6.93 9.82V21h-5v-8.18L2.57 3zm3.86 2l5.07 7.18V19h1v-6.82L17.57 5H6.43z',
    };

    /**
     * An inline SVG icon, byte-identical to the TDesign component OpenTu
     * renders (`<Icon size="16px" />`).
     */
    function icon(name, size) {
        const path = ICON_PATHS[name];
        if (!path) return '';
        const px = size || 16;
        return '<svg class="t-icon t-icon-' + name + '" viewBox="0 0 24 24" width="' + px +
            '" height="' + px + '" fill="none" aria-hidden="true"><path fill="currentColor" d="' +
            path + '"/></svg>';
    }

    // ── State ─────────────────────────────────────────────────────────

    // The panel state is kept in localStorage, so a reload brings the
    // user back to the tab and the filter they were looking at
    // (OpenTu ProjectDrawer.tsx:134-141 does the same for its tabs).
    // The module is loaded before task-queue.js — see
    // templates/gallery.html.
    const UIState = window.MagpieUiState;
    const QUEUE_STATE_KEY = 'queue.state';

    const QueueState = {
        tasks: [],
        tab: 'all',
        filter: '',
        includeArchived: false,
        // The counters of the five tabs.
        //
        // They come from the server, not from a tally of ``tasks``: the
        // browser only ever holds one page of rows, so a local tally
        // would report the size of the *page* instead of the size of the
        // *queue*. The server counts every row, so 「历史」 is right even
        // though the archived rows are not loaded.
        counts: { all: 0, active: 0, failed: 0, completed: 0, archived: 0 },
        // The revision of the counters that are on the screen.
        //
        // The list answer and the event stream are two independent
        // channels, so their snapshots are taken at different moments. The
        // revision tells the browser which of the two is the newer one — a
        // snapshot that is older than the one on the screen is dropped.
        //
        // ``null`` means "nothing on the screen yet": the first snapshot
        // is then always taken. It has to be ``null`` and not ``undefined``
        // — the check in ``applyCounts`` compares against ``null``, and an
        // ``undefined`` would make ``revision <= undefined`` silently
        // always false, so the revision would never be enforced.
        countsRevision: null,
        loading: false,
        loaded: false,
        // A load that was asked for while another one was in flight. Only
        // one is kept — the newest request supersedes the older ones.
        reloadQueued: false,
        error: '',
        pollTimer: null,
        // The 1s ticker that keeps the simulated progress of a running
        // image task moving (OpenTu useImageTaskProgress.ts:7).
        progressTimer: null,
        // Whether a 「疑似卡住」 task is on the screen (阶段二.3).
        //
        // The ticker watches this: the flag is a property of the moment,
        // so the row has to be repainted the moment it flips — and a
        // repaint of the whole list is only worth it when something
        // actually changed.
        stalledShown: false,
        listeners: [],
        // OpenTu TaskQueuePanel.tsx selectionMode / selectedTaskIds
        selectionMode: false,
        selectedTaskIds: new Set(),
        // SSE state
        stream: null,
        streamState: 'idle',
        // The ids of the tasks the server reported as deleted. The event
        // bus replays its history to every browser that connects, so a
        // reload replays the old "task failed" frame of a task that was
        // cleared in the meantime. These ids are the tombstones that keep
        // such a replay from putting the deleted task back into the queue.
        deletedTaskIds: new Set(),
        // Virtual list scroll bookkeeping
        scrollTop: 0,
        viewportHeight: 0,
        // The measured height of every row that has been painted, keyed
        // by the **id of the task** the row shows.
        //
        // The rows are content-driven, so their heights differ. The list
        // measures the rows it paints and remembers the measurements
        // here, and the geometry of the list (the window and the two
        // spacers) is computed from them.
        //
        // The key is the task id — not the index: a new task is pushed
        // to the front of the list and a deleted one shifts everything
        // behind it, so an index-keyed map would hand the height of one
        // task to another and the whole list would drift.
        rowHeights: new Map(),
        // The width the measurements were taken at — a card that is
        // narrower is taller, so the measurements are thrown away when
        // the width changes.
        rowHeightsWidth: 0,
        // The average of the measured heights — the estimate used for
        // the rows that were never painted.
        avgRowHeight: 0,
        // The pending measurement frame — only one may be in flight, or
        // the list would repaint itself several times per frame.
        measureFrame: null,
        // The number of paints of the virtual list. The measurement
        // carries the number it was scheduled for, so a measurement of
        // a list that has been painted again in the meantime is thrown
        // away instead of measuring the wrong rows.
        vlistGeneration: 0,
        // The scroll container of the virtualised list. It is kept across
        // re-renders so the rows can be swapped without the scrollbar
        // jumping back to the top — and so the offset never has to be
        // written back (see ``renderVirtualList``).
        vlistEl: null,
        // The tasks the virtual window is built from. The scroll handler
        // needs them when it repaints the window.
        vlistTasks: null,
        // Set while the scroll offset is written back on purpose.
        //
        // Writing the offset fires a ``scroll`` event of its own, and that
        // event would rebuild the window and write the offset back again —
        // an endless loop that rebuilds the list on every single frame
        // and leaves the panel completely unresponsive.
        restoringScroll: false,
        // 按 id 索引的任务表。
        //
        // 旧代码到处用 ``QueueState.tasks.find(t => t.id === id)`` 找任务
        // —— 那是 O(n) 的线性查找，而它在**每秒一次的进度刷新**里对
        // **每一个**可见行都要做一遍。一屏 30 行、队列里 200 个任务，
        // 就是每秒 30 × 200 = 6000 次比较。
        //
        // 这张 Map 让查找变成 O(1)。它和 ``tasks`` 一起维护 —— 凡是
        // 改动 ``tasks`` 的地方都要同步改动它。
        taskIndex: new Map(),
        // 索引是为**哪一张数组**建的 —— 用来发现「数组被换掉了，
        // 索引没跟上」的情况（见 ``findTask``）。
        taskIndexSource: null,
        taskIndexLength: -1,
    };

    /**
     * 重建按 id 索引的任务表。
     *
     * 任务列表不大（几百个），所以每次改动之后整张重建一次比「就地
     * 增量维护」更简单，也更不容易出错 —— 少写一处同步逻辑，就少一处
     * 会让索引和列表对不上的地方。
     */
    function reindexTasks() {
        const index = QueueState.taskIndex;
        index.clear();
        const tasks = QueueState.tasks;
        for (let i = 0; i < tasks.length; i++) {
            index.set(tasks[i].id, tasks[i]);
        }
        QueueState.taskIndexSource = tasks;
        QueueState.taskIndexLength = tasks.length;
    }

    /**
     * 索引还是新的吗？
     *
     * 任务数组有两条路会变：整份换掉（列表加载、合并）和增删
     * （一个任务被删掉）。前者换了数组对象，后者改了长度 —— 两种都
     * 靠这两个字段认出来。认出来就重建一次索引。
     */
    function taskIndexIsFresh() {
        return QueueState.taskIndexSource === QueueState.tasks
            && QueueState.taskIndexLength === QueueState.tasks.length;
    }

    /**
     * 按 id 找任务 —— 找不到就是 ``undefined``。
     *
     * 这是 ``QueueState.tasks.find(t => t.id === id)`` 的 O(1) 版本。
     */
    function findTask(taskId) {
        if (!taskIndexIsFresh()) reindexTasks();
        return QueueState.taskIndex.get(taskId);
    }

    // ── Helpers ───────────────────────────────────────────────────────

    function el(id) { return document.getElementById(id); }

    /**
     * Remember the panel state — the tab and the query.
     *
     * A reload used to reset all of it back to the defaults.
     */
    function saveQueueState() {
        if (!UIState) return;
        UIState.write(QUEUE_STATE_KEY, {
            tab: QueueState.tab,
            filter: QueueState.filter,
        });
    }

    /**
     * The stored panel state.
     *
     * The stored value may come from an older build, so every field is
     * validated against the known tabs before it is used.
     */
    function readQueueState() {
        const fallback = { tab: 'all', filter: '' };
        if (!UIState) return fallback;
        const stored = UIState.readObject(QUEUE_STATE_KEY, {
            tab: 'string',
            filter: 'string',
        }, fallback);
        if (TABS.every((tab) => tab.key !== stored.tab)) stored.tab = 'all';
        return stored;
    }

    /**
     * Put the panel back into the state it was in before the reload.
     *
     * The archived tab needs the archived tasks to be loaded, so the
     * queue is fetched with the flag the tab implies.
     */
    function restoreQueueState() {
        const stored = readQueueState();
        QueueState.tab = stored.tab;
        QueueState.filter = stored.filter;
        QueueState.includeArchived = QueueState.tab === 'archived';
    }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function apiFetch(url, options) {
        return fetch(url, Object.assign({
            headers: { 'Content-Type': 'application/json' },
        }, options || {})).then((res) => {
            if (!res.ok) {
                return res.json().catch(() => ({})).then((data) => {
                    throw new Error(data.detail || data.error || ('请求失败 (' + res.status + ')'));
                });
            }
            return res.json();
        });
    }

    function toast(message, kind) {
        if (typeof window.showToast === 'function') {
            window.showToast(message);
            return;
        }
        if (window.MagpieApiConfig && typeof window.MagpieApiConfig.showToast === 'function') {
            window.MagpieApiConfig.showToast(message, kind);
        }
    }

    /**
     * Ask the user a yes/no question.
     *
     * The native ``window.confirm`` is **unusable** in this app — it runs
     * in a webview, Chromium's modal dialogs are disabled and the call
     * may never return, so the button looks dead. ``app-dialog.js`` wraps
     * the real DOM dialog for exactly this reason.
     *
     * @param {string} message  The question.
     * @param {object} [options]  { body, okText, cancelText, danger }
     * @returns {Promise<boolean>}
     */
    function askConfirm(message, options) {
        const dialog = window.MagpieDialog;
        if (!dialog || typeof dialog.confirm !== 'function') {
            // No dialog available — proceed rather than freeze the button.
            return Promise.resolve(true);
        }
        return dialog.confirm(message, options);
    }

    /**
     * The creation time of a task (OpenTu ``formatDateTime``).
     *
     * The queue stores ``YYYY-MM-DD HH:MM:SS`` in *local* time (SQLite's
     * ``datetime('now','localtime')``), so the string is already in the
     * shape OpenTu renders: "2026-10-23 17:51:41".
     */
    function formatTime(value) {
        if (!value) return '';
        const text = String(value).trim();
        const match = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
        if (match) return match[1] + ' ' + match[2];
        const short = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
        if (short) return short[1] + ' ' + short[2];
        return text;
    }

    /**
     * Parse a stored timestamp into milliseconds.
     *
     * The queue stores ``YYYY-MM-DD HH:MM:SS`` in *local* time (SQLite's
     * ``datetime('now','localtime')``), so the string is parsed as local
     * time — the counterpart of the backend's ``_parse_timestamp``.
     */
    function parseTimestamp(value) {
        if (!value) return null;
        if (typeof value === 'number' && isFinite(value)) {
            // Unix milliseconds.
            return value > 1e12 ? value : value * 1000;
        }
        const text = String(value).trim();
        if (!text) return null;
        if (/^\d+$/.test(text)) {
            const numeric = Number(text);
            return numeric > 1e12 ? numeric : numeric * 1000;
        }
        const match = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
        if (!match) return null;
        return new Date(
            Number(match[1]), Number(match[2]) - 1, Number(match[3]),
            Number(match[4]), Number(match[5]), Number(match[6])
        ).getTime();
    }

    /**
     * OpenTu TaskItem.tsx formatAudioDuration() — the length of an audio
     * clip as "m:ss".
     */
    function formatAudioDuration(duration) {
        if (typeof duration !== 'number' || !isFinite(duration) || duration <= 0) {
            return '';
        }
        const totalSeconds = Math.round(duration);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return minutes + ':' + String(seconds).padStart(2, '0');
    }

    /**
     * OpenTu task-utils.ts formatTaskDuration() — "1h 2m 3s" / "2m 3s" / "3s".
     */
    function formatTaskDuration(ms) {
        if (ms == null || !isFinite(ms) || ms < 0) return '';
        const seconds = Math.floor(ms / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);
        if (hours > 0) return hours + 'h ' + (minutes % 60) + 'm ' + (seconds % 60) + 's';
        if (minutes > 0) return minutes + 'm ' + (seconds % 60) + 's';
        return seconds + 's';
    }

    /**
     * A duration in a compact form — 「12m 30s」.
     *
     * The stalled hint says "已等待 X，最多再等 Y", so the numbers have
     * to read at a glance: the full "1h 2m 3s" form is too long for
     * that.
     */
    function formatDurationShort(seconds) {
        if (seconds == null || !isFinite(seconds) || seconds < 0) return '—';
        const total = Math.floor(seconds);
        const minutes = Math.floor(total / 60);
        if (minutes > 0) return minutes + ' 分 ' + (total % 60) + ' 秒';
        return total + ' 秒';
    }

    /**
     * OpenTu TaskItem.tsx — how long the task ran.
     *
     * OpenTu measures from ``startedAt`` to ``completedAt`` and keeps
     * counting while the task is still running. The backend stores both
     * timestamps in local time.
     */
    function taskDuration(task) {
        if (!task) return '';
        const started = parseTimestamp(task.startedAt);
        if (!started) return '';
        const completed = parseTimestamp(task.completedAt);
        const end = completed || Date.now();
        return formatTaskDuration(end - started);
    }

    /**
     * The pixel size of a finished image (OpenTu formatImageTaskResultSize).
     *
     * OpenTu shows the real dimensions of the produced image and falls back
     * to the requested ones while the task is still running. The separator
     * is the multiplication sign (U+00D7), the way OpenTu writes it.
     */
    function imageTaskResultSize(task) {
        if (!task || task.type !== 'image') return '';
        const result = task.result || {};
        const width = result.width || (task.params && task.params.width);
        const height = result.height || (task.params && task.params.height);
        if (width && height) return width + '×' + height;
        return '';
    }

    /**
     * The size label of a task row (OpenTu TaskItem.tsx ``sizeLabel``).
     *
     * An image shows its pixel size; every other type shows the requested
     * width/height.
     */
    function taskSizeLabel(task) {
        if (!task) return '';
        if (task.type === 'image') return imageTaskResultSize(task);
        const params = task.params || {};
        const result = task.result || {};
        const width = result.width || params.width;
        const height = result.height || params.height;
        if (width && height) return width + '×' + height;
        return '';
    }

    /**
     * The result URL of a non-image task (video / audio).
     * The backend stores the payload under ``result``.
     */
    function mediaUrl(task) {
        const result = task && task.result;
        if (!result || typeof result !== 'object') return '';
        if (typeof result.url === 'string' && result.url) return result.url;
        return '';
    }

    /** OpenTu TaskItem.tsx getTaskBatchDisplayIndex() — 1-based slot number. */
    function batchDisplayIndex(task) {
        const raw = task && task.batchIndex;
        if (!raw) return null;
        return raw >= 1 ? raw : raw + 1;
    }

    // ── Data loading ──────────────────────────────────────────────────

    /**
     * How far a task has progressed. A terminal state is always the most
     * advanced; ``pending`` is the least.
     */
    const STATUS_RANK = {
        pending: 0,
        processing: 1,
        completed: 2,
        failed: 2,
        cancelled: 2,
    };

    /**
     * Merge a freshly fetched list, dropping the tasks that are gone from
     * the server (deleted or archived out of the current view).
     *
     * The server's list is authoritative about *which* tasks exist, but the
     * SSE stream is authoritative about *what state* they are in — so the
     * membership comes from the response while the state of a known task
     * comes from whichever source is further along.
     */
    /**
     * The failure block of a task row.
     *
     * The row carries the short message — the sentence the server built
     * out of the upstream answer — and the raw provider answer is behind a
     * toggle. Before, the raw answer was pasted into the row itself, so a
     * 400 filled the whole card with provider JSON.
     */
    function renderErrorBlock(task) {
        const details = task.errorDetails || {};
        const original = details.originalError;
        const code = task.errorCode || details.apiErrorCode || '';

        let html = '<div class="tq-item__error">' + esc(task.error);
        if (code) {
            html += '<span class="tq-item__error-code">' + esc(code) + '</span>';
        }
        if (original) {
            html += '<button type="button" class="tq-item__error-toggle" ' +
                'data-tq-action="toggle-error-details" ' +
                'data-tq-id="' + esc(task.id) + '" ' +
                'aria-expanded="false">详情</button>' +
                '<pre class="tq-item__error-details" hidden>' +
                esc(original) + '</pre>';
        }
        html += '</div>';

        // The conclusion — the sentence that says what to do.
        //
        // The message above says *what happened*; this says *so what*.
        // The server computes it (``image_errors.human_readable_reason``)
        // and sends it with the row, so the queue and the diagnostic
        // panel never disagree about a failure.
        //
        // It is only shown when the row carries one — a task that failed
        // before the classification existed has no conclusion.
        if (task.errorReason) {
            html += '<div class="tq-item__error-reason">' +
                esc(task.errorReason) + '</div>';
        }

        return html;
    }

    /**
     * The signature of a task — the parts of it that decide how tall
     * its row is.
     *
     * The height of a row is measured, so a measurement is only valid
     * as long as the row still looks the same. The prompt, the status,
     * the error and the result decide the shape of the card, so the
     * signature is built from them.
     */
    function rowSignature(task) {
        if (!task) return '';
        const result = task.result || {};
        return [
            task.prompt || '',
            task.status || '',
            task.error || '',
            task.errorCode || '',
            // The conclusion changes the height of the row — a row with a
            // conclusion is taller than one without, so the measurement
            // of the old row is stale.
            task.errorReason || '',
            task.model || '',
            task.providerName || '',
            task.type || '',
            task.batchId || '',
            task.batchTotal || '',
            result.text || result.chatResponse || result.lyrics || '',
            result.duration == null ? '' : result.duration,
        ].join('');
    }

    function mergeTasks(incoming, current) {
        const byId = new Map();
        current.forEach((task) => byId.set(task.id, task));

        const merged = [];
        const incomingIds = new Set();
        incoming.forEach((task) => {
            const existing = byId.get(task.id);
            if (!existing) {
                merged.push(task);
                incomingIds.add(task.id);
                return;
            }
            incomingIds.add(task.id);
            const existingRank = STATUS_RANK[existing.status];
            const incomingRank = STATUS_RANK[task.status];
            const winner = existingRank > incomingRank ? existing : task;
            merged.push(winner);
            // The row may look different now — a task that failed grows
            // an error block — so the measurement of its row is stale.
            // It is thrown away, and the row is measured again the next
            // time it is painted.
            if (rowSignature(winner) !== rowSignature(existing)) {
                QueueState.rowHeights.delete(winner.id);
            }
        });

        // A task that is still running may be missing from the answer of
        // the server: the row was created by an event frame, and the list
        // that was fetched a moment earlier did not know it yet. Such a
        // task is kept — dropping it would make a running task vanish
        // from the queue (and come back a second later).
        //
        // Only the tasks that are *in flight* are kept. A finished task
        // that the server did not return is really gone (archived or
        // deleted), and keeping it would show a stale 「已完成」 row.
        current.forEach((task) => {
            if (!task || incomingIds.has(task.id)) return;
            if (QueueState.deletedTaskIds.has(task.id)) return;
            if (task.status !== 'pending' && task.status !== 'processing') return;
            merged.push(task);
        });

        return merged;
    }

    function loadTasks() {
        // A load is already in flight. Its answer belongs to the tab that
        // was active when it was started — so the answer is dropped and a
        // **new** load is queued for the tab that is active now. Without
        // the queue the switch would show the rows of the tab it just
        // left (or the rows of the tab it is entering, if the timing is
        // the other way round).
        if (QueueState.loading) {
            QueueState.reloadQueued = true;
            return Promise.resolve(QueueState.tasks);
        }
        QueueState.loading = true;
        // The tab the request belongs to — a tab switch during the
        // request makes the answer stale.
        const requestedTab = QueueState.tab;
        // The 「历史」 tab asks for the archived rows *alone*. Asking for
        // ``include_archived=true`` instead returns the archived and the
        // live rows mixed together, so the archived ones get pushed out of
        // the limit and the tab shows the *oldest* rows instead of the
        // newest ones.
        const query = (requestedTab === 'archived'
            ? '?archived_only=true'
            : '?include_archived=false') +
            '&limit=200';
        return apiFetch('/api/tasks' + query)
            .then((data) => {
                // The tab changed while the request was in flight — the
                // answer is about the tab the user just left. It is
                // dropped, and the queued load below fetches the rows of
                // the tab that is active now.
                if (requestedTab !== QueueState.tab) {
                    QueueState.reloadQueued = true;
                    return QueueState.tasks;
                }
                const incoming = data.tasks || [];
                // The server's list is authoritative about which tasks exist,
                // so a task that shows up in it is alive again — the tombstone
                // left over from an earlier deletion must not hide it.
                incoming.forEach((task) => {
                    if (task && task.id) QueueState.deletedTaskIds.delete(task.id);
                });
                QueueState.tasks = mergeTasks(incoming, QueueState.tasks);
                reindexTasks();
                // The counters of the five tabs come from the server — they
                // count every row, not just the rows of this page.
                //
                // The revision travels with them: the list and the event
                // stream are two independent channels, so a frame that
                // arrives later can easily carry an *older* snapshot. The
                // revision lets the browser keep the newer of the two —
                // without it the 「历史」 counter would walk backwards.
                applyCounts(data.counts, data.countsRevision);
                QueueState.error = '';
                QueueState.loaded = true;
                render();
                updateBadge();
                emit('tasks');
                return QueueState.tasks;
            })
            .catch((err) => {
                QueueState.error = err.message || '队列加载失败';
                render();
                return [];
            })
            .finally(() => {
                QueueState.loading = false;
                // A load that was asked for while this one was in flight
                // gets its own request — exactly one, no matter how many
                // callers asked for it.
                if (QueueState.reloadQueued) {
                    QueueState.reloadQueued = false;
                    loadTasks();
                }
            });
    }

    // ── Event stream (OpenTu taskUpdates$ parity) ─────────────────────

    /**
     * Apply a task event to the local list — the browser-side counterpart of
     * OpenTu's ``applyTaskEvent`` (useTaskQueue.ts:130-159).
     *
     * The event carries the full task, so the update is incremental: a
     * created task is prepended, a deleted one is filtered out and every
     * other event replaces the matching entry in place.
     *
     * ``event.replay`` marks a frame that came from the server's history
     * buffer (the stream replays it when the browser connects). A
     * replayed frame describes a task that finished a while ago — the
     * user has already seen it — so it must not raise a notification. The
     * list still has to follow it, because the replay is what brings a
     * (re)connecting browser back in sync.
     */
    function applyTaskEvent(event) {
        if (!event) return;
        const type = event.type;
        const task = event.task || {};
        const replayed = !!event.replay;

        // The server attaches the authoritative tab counters to every frame
        // it publishes, so the numbers follow the queue even when the
        // change happened in another browser tab or while this one was
        // closed. They are applied *before* the list is touched, so the
        // counters and the rows never disagree for a frame.
        //
        // The revision travels with them: the list answer and the event
        // stream are two independent channels, so a replayed frame can
        // easily carry a snapshot that is *older* than the one already on
        // the screen. Without the revision such a frame would walk the
        // numbers backwards — the 「历史」 tab would suddenly show fewer
        // archived tasks than it did a second ago.
        const countsChanged = applyCounts(event.counts, event.countsRevision);

        if (type === EVENT_TYPES.taskDeleted) {
            if (task.id) {
                // The tombstone outlives the event itself: the bus replays
                // its history on every reconnect, so the frame that reports
                // the deletion can arrive *after* an older frame that
                // carries the same task. Remembering the id keeps the
                // deleted task from being resurrected by that replay.
                QueueState.deletedTaskIds.add(task.id);
                const before = QueueState.tasks.length;
                QueueState.tasks = QueueState.tasks.filter((t) => t.id !== task.id);
                reindexTasks();
                QueueState.selectedTaskIds.delete(task.id);
                QueueState.rowHeights.delete(task.id);
                if (QueueState.tasks.length !== before || countsChanged) {
                    render();
                    updateBadge();
                    emit('tasks', { replayed: replayed });
                }
            }
            return;
        }

        if (type === EVENT_TYPES.taskSynced && Array.isArray(task.archived)) {
            // The server announced that a batch of tasks fell out of the
            // retention window and moved over to the 「历史」 tab.
            //
            // The rows have to leave the local list as well: they are
            // archived now, so they belong to the 「历史」 tab — but the
            // browser only holds the rows of the *current* view, and a
            // stale row would keep showing up as a live 「已完成」 task.
            const before = QueueState.tasks.length;
            QueueState.tasks = QueueState.tasks.filter(
                (t) => task.archived.indexOf(t.id) < 0);
            reindexTasks();
            QueueState.selectedTaskIds.forEach((id) => {
                if (task.archived.indexOf(id) >= 0) QueueState.selectedTaskIds.delete(id);
            });
            if (QueueState.tasks.length !== before || countsChanged) {
                render();
                updateBadge();
                emit('tasks', { replayed: replayed });
            }
            return;
        }

        if (!task.id) {
            // A frame without a task (a rejection, for instance) can still
            // carry the counters — they have to be painted anyway.
            if (countsChanged) {
                render();
                updateBadge();
            }
            return;
        }

        // A task the server already deleted must not come back through a
        // replayed event (see the tombstone above).
        if (QueueState.deletedTaskIds.has(task.id)) return;

        const index = QueueState.tasks.findIndex((t) => t.id === task.id);
        if (index >= 0) {
            QueueState.tasks[index] = task;
            // The index must follow the swap.
            //
            // The row is replaced **in place** — the array reference and
            // its length stay the same, so ``taskIndexIsFresh()`` keeps
            // saying the index is fine and it is never rebuilt. The index
            // would then still point at the **old** object — one without
            // ``imageId``.
            //
            // The batch canvas reads its task state through that index
            // (``syncFromQueue`` → ``taskIndex.get(...)``), so it kept
            // seeing a task without a picture and rendered the 「已完成」
            // placeholder instead of the thumbnail — until a page reload
            // replaced the whole array and the index was rebuilt.
            QueueState.taskIndex.set(task.id, task);
        } else {
            QueueState.tasks.unshift(task);
            // Keep the index in step for new rows too — the batch
            // canvas reads ``taskIndex`` directly (``syncFromQueue``),
            // so a task that only lands in the array is invisible to it
            // until something happens to rebuild the index.
            QueueState.taskIndex.set(task.id, task);
        }

        // The row may look different now — a task that failed grows an
        // error block, a running task grows a progress bar — so the
        // measurement of its row is stale. It is thrown away, and the
        // row is measured again the next time it is painted.
        QueueState.rowHeights.delete(task.id);

        QueueState.loaded = true;
        render();
        updateBadge();
        emit('tasks', { replayed: replayed });
    }

    /**
     * Subscribe to the server's SSE feed. This is what makes the queue feel
     * live: a task submitted in the composer appears immediately, and every
     * phase change lands without waiting for the next poll.
     */
    function startStream() {
        if (QueueState.stream || typeof EventSource === 'undefined') return;
        QueueState.streamState = 'connecting';

        let source;
        try {
            source = new EventSource('/api/tasks/stream');
        } catch (err) {
            QueueState.streamState = 'error';
            return;
        }
        QueueState.stream = source;

        source.addEventListener('open', () => {
            QueueState.streamState = 'open';
        });
        source.addEventListener('task', (event) => {
            try {
                const payload = JSON.parse(event.data);
                applyTaskEvent(payload);
            } catch (err) {
                /* a malformed frame must not break the stream */
            }
        });
        source.addEventListener('error', () => {
            // EventSource reconnects on its own; the poll timer below is the
            // safety net that keeps the list correct while it is down.
            QueueState.streamState = 'error';
        });
    }

    function stopStream() {
        if (QueueState.stream) {
            try { QueueState.stream.close(); } catch (err) { /* already closed */ }
            QueueState.stream = null;
        }
        QueueState.streamState = 'idle';
    }

    function onTasksChanged(listener) {
        if (typeof listener === 'function') QueueState.listeners.push(listener);
    }

    function emit(name, detail) {
        QueueState.listeners.forEach((fn) => {
            // The detail carries the context of the change — most
            // importantly ``replayed``, which tells the listener that the
            // frame came from the server's history buffer rather than
            // from something that just happened.
            try { fn(name, detail); } catch (err) { /* listener errors must not break the queue */ }
        });
    }

    // ── Actions ───────────────────────────────────────────────────────

    function createTask(payload) {
        return apiFetch('/api/tasks', {
            method: 'POST',
            body: JSON.stringify(payload || {}),
        }).then((res) => {
            if (res && res.ok === false) throw new Error(res.error || '提交失败');
            // A request that asks for several outputs fans out into several
            // tasks (OpenTu createQueueTask) — show all of them right away.
            const created = res.tasks && res.tasks.length ? res.tasks : (res.task ? [res.task] : []);
            created.forEach((task) => {
                if (task && !QueueState.tasks.some((t) => t.id === task.id)) {
                    QueueState.tasks.unshift(task);
                    // Same index upkeep as ``applyTaskEvent`` — without
                    // it the batch canvas (which reads ``taskIndex``
                    // directly) cannot see freshly submitted tasks.
                    QueueState.taskIndex.set(task.id, task);
                }
            });
            if (created.length) {
                render();
                updateBadge();
                // Tell the listeners that the task list changed — this is
                // what makes the generation progress card appear on the
                // gallery the moment the request is accepted (OpenTu
                // inserts its canvas anchor at submission time).
                emit('tasks');
            }
            // Return the whole response so the caller can report how many
            // tasks the submission fanned out into.
            return res;
        });
    }

    function retryTask(taskId) {
        return apiFetch('/api/tasks/' + encodeURIComponent(taskId) + '/retry', { method: 'POST' })
            .then((res) => {
                if (res && res.ok === false) throw new Error(res.error || '重试失败');
                toast('已重新排队');
                loadTasks();
                return res.task;
            });
    }

    // 阶段二.3 —— 提前重试一个「疑似卡住」的任务。
    //
    // The task is still running, so the server needs to be told that the
    // retry is deliberate: it cancels the old attempt (the worker that
    // is still waiting upstream must not deliver a picture over the
    // fresh one) and starts a new execution.
    function retryStalledTask(taskId) {
        return apiFetch('/api/tasks/' + encodeURIComponent(taskId) + '/retry', {
            method: 'POST',
            body: JSON.stringify({ stalled: true }),
        }).then((res) => {
            if (res && res.ok === false) throw new Error(res.error || '提前重试失败');
            toast('已放弃等待，重新排队');
            loadTasks();
            return res.task;
        });
    }

    function cancelTask(taskId) {
        return apiFetch('/api/tasks/' + encodeURIComponent(taskId) + '/cancel', { method: 'POST' })
            .then((res) => {
                if (res && res.ok === false) throw new Error(res.error || '取消失败');
                toast('任务已取消');
                loadTasks();
                return res.task;
            });
    }

    function deleteTask(taskId) {
        return apiFetch('/api/tasks/' + encodeURIComponent(taskId), { method: 'DELETE' })
            .then(() => {
                toast('任务已删除');
                loadTasks();
            });
    }

    // OpenTu useTaskQueue.ts batchDeleteTasks / batchRetryTasks / batchCancelTasks
    function batchRetry(taskIds) {
        return apiFetch('/api/tasks/retry', {
            method: 'POST',
            body: JSON.stringify({ taskIds: taskIds }),
        }).then((res) => {
            toast('已重新排队 ' + (res.count || 0) + ' 个任务');
            loadTasks();
            return res;
        });
    }

    function batchCancel(taskIds) {
        return apiFetch('/api/tasks/cancel', {
            method: 'POST',
            body: JSON.stringify({ taskIds: taskIds }),
        }).then((res) => {
            toast('已取消 ' + (res.count || 0) + ' 个任务');
            loadTasks();
            return res;
        });
    }

    function batchDelete(taskIds) {
        return apiFetch('/api/tasks/delete', {
            method: 'POST',
            body: JSON.stringify({ taskIds: taskIds }),
        }).then((res) => {
            toast('已删除 ' + (res.count || 0) + ' 个任务');
            loadTasks();
            return res;
        });
    }

    // OpenTu useTaskQueue.ts clearCompletedTasks / clearFailedTasks
    function clearByStatus(statuses, label) {
        return apiFetch('/api/tasks/clear', {
            method: 'POST',
            body: JSON.stringify({ statuses: statuses }),
        }).then((res) => {
            toast('已清除 ' + (res.count || 0) + ' 个' + label);
            // Drop the cleared tasks from the local list right away instead of
            // waiting for the server round trip to come back — the list has
            // to match what the user just asked for before anything else
            // happens.
            QueueState.tasks = QueueState.tasks.filter(
                (t) => statuses.indexOf(t.status) < 0);
            reindexTasks();
            QueueState.selectedTaskIds.clear();
            render();
            updateBadge();
            loadTasks();
            return res;
        });
    }

    // ── Download (OpenTu smartDownload) ───────────────────────────────

    /**
     * The files a finished task produced.
     *
     * Ported from OpenTu ``buildTaskDownloadItems``
     * (``utils/download-utils.ts``): a task may hold several results, and
     * each of them becomes a download item with a generated filename.
     *
     * A picture that lives in the library has no URL of its own — the
     * upstream answered with the bytes and they were written to disk. The
     * download still has to work, so the library file stands in for the
     * missing URL (OpenTu hands the picture itself to the browser, the
     * same way ``/api/file/{id}`` serves it here).
     */
    function buildDownloadItems(task) {
        const result = (task && task.result) || {};
        const urls = [];
        if (Array.isArray(result.urls) && result.urls.length) {
            result.urls.forEach((url) => { if (url) urls.push(url); });
        } else if (result.url) {
            urls.push(result.url);
        }
        if (!urls.length && task && task.imageId) {
            urls.push('/api/file/' + encodeURIComponent(task.imageId));
        }
        if (!urls.length) return [];

        const params = (task && task.params) || {};
        const baseName = result.title || params.title || task.prompt || '';
        const items = urls.map((url, index) => ({
            url: url,
            filename: buildDownloadFilename(
                baseName, task.type, urls.length > 1 ? '-' + (index + 1) : '',
                result.format),
        }));
        return items;
    }

    /**
     * The download filename of a result (OpenTu ``buildDownloadFilename``).
     *
     * OpenTu sanitises the base name, keeps Chinese characters and dots,
     * turns spaces into dashes and limits it to 50 characters.
     *
     * The extension follows the *real* media format of the result, so an
     * animated answer is saved as ``.gif`` and not as ``.png``.
     */
    function buildDownloadFilename(baseName, type, suffix, format) {
        const normalized = sanitizeFilename(baseName || '') ||
            (TYPE_LABELS[type] || type || 'media');
        const cleaned = String(format || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const extension = cleaned ||
            { image: 'png', video: 'mp4', audio: 'mp3' }[type] || 'bin';
        return normalized + (suffix || '') + '.' + extension;
    }

    /** OpenTu ``sanitizeFilename`` (packages/utils/src/string/index.ts). */
    function sanitizeFilename(text, maxLength) {
        return String(text || '')
            .replace(/[^a-zA-Z0-9\u4e00-\u9fa5\s.-]/g, '')
            .replace(/\s+/g, '-')
            .substring(0, maxLength || 50);
    }

    /** Save a blob under ``filename`` (OpenTu ``downloadFromBlob``). */
    function downloadFromBlob(blob, filename) {
        const blobUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        // Give the browser a moment to start the download before the URL is
        // released (OpenTu does the same).
        setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 1000);
    }

    /** OpenTu ``downloadFile`` — fetch a URL and save it as a blob. */
    function downloadFile(url, filename) {
        return fetch(url, { referrerPolicy: 'no-referrer' }).then(function (response) {
            if (!response.ok) {
                throw new Error('HTTP error! status: ' + response.status);
            }
            return response.blob();
        }).then(function (blob) {
            downloadFromBlob(blob, filename);
        });
    }

    /**
     * Download a finished task's result.
     *
     * Ported from OpenTu ``handleDownload`` (TaskQueuePanel.tsx): the server
     * hands the file over, and a cross-origin result that cannot be fetched
     * is opened in a new tab instead.
     */
    function downloadTask(taskId) {
        const task = QueueState.tasks.find(function (t) { return t.id === taskId; });
        if (!task) return Promise.resolve();

        const items = buildDownloadItems(task);
        if (!items.length) {
            toast('没有可下载的结果', 'warn');
            return Promise.resolve();
        }
        if (items.length === 1) {
            const item = items[0];
            return downloadFile('/api/tasks/' + encodeURIComponent(taskId) + '/download', item.filename)
                .then(function () { toast('下载成功'); })
                .catch(function () {
                    // The result may live on the upstream server — fall back to
                    // opening it (OpenTu's cross-origin fallback).
                    if (item.url) {
                        window.open(item.url, '_blank', 'noopener');
                        toast('资源不支持直接下载，已打开链接');
                        return;
                    }
                    toast('下载失败，请稍后重试', 'error');
                });
        }

        // Several results: OpenTu packs them into one ZIP.
        return downloadAsZip(taskId, items).then(function (count) {
            toast(count > 1 ? ('多图已开始下载（' + count + ' 个）') : '下载成功');
        }).catch(function () {
            toast('下载失败，请稍后重试', 'error');
        });
    }

    /**
     * Pack several results into one ZIP (OpenTu ``downloadAsZip``).
     *
     * The browser has no ZIP writer, so the server is asked for the archive
     * — it already has the files on disk.
     */
    function downloadAsZip(taskId, items) {
        return apiFetch('/api/tasks/' + encodeURIComponent(taskId) + '/download-batch', {
            method: 'POST',
            body: JSON.stringify({ items: items }),
        }).then(function (res) {
            if (!res || !res.ok) throw new Error((res && res.error) || '打包失败');
            if (res.url) {
                window.open(res.url, '_blank', 'noopener');
                return items.length;
            }
            return downloadFile('/api/tasks/' + encodeURIComponent(taskId) + '/download-batch',
                res.filename || 'magpie_download.zip').then(function () { return items.length; });
        });
    }

    // ── Prefill (OpenTu requestAIInputPrefill) ────────────────────────

    /**
     * Copy a finished task's text to the clipboard.
     *
     * Ported from OpenTu's "复制歌词" button (TaskItem.tsx → ``CopyIcon``):
     * the lyrics / chat answer of the result goes into the clipboard.
     */
    function copyTaskText(taskId) {
        const task = QueueState.tasks.find(function (t) { return t.id === taskId; });
        if (!task) return Promise.resolve();
        const result = task.result || {};
        const text = result.text || result.chatResponse || result.lyrics || '';
        if (!text) {
            toast('没有可复制的文本', 'warn');
            return Promise.resolve();
        }
        return copyToClipboard(text).then(function () {
            toast('已复制到剪贴板');
        }).catch(function () {
            toast('复制失败，请手动选择文本', 'error');
        });
    }

    /**
     * Write text into the clipboard.
     *
     * The async Clipboard API needs a secure context, so the legacy
     * ``document.execCommand`` path stays as the fallback.
     */
    function copyToClipboard(text) {
        if (navigator.clipboard && window.isSecureContext) {
            return navigator.clipboard.writeText(text);
        }
        return new Promise(function (resolve, reject) {
            const area = document.createElement('textarea');
            area.value = text;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            let ok = false;
            try {
                ok = document.execCommand('copy');
            } catch (err) {
                ok = false;
            }
            document.body.removeChild(area);
            if (ok) resolve();
            else reject(new Error('copy failed'));
        });
    }

    /**
     * Fill the composer with a finished task's parameters.
     *
     * Ported from OpenTu ``handleRegenerate`` (TaskQueuePanel.tsx): the
     * server rebuilds the payload and the composer is filled with it. The
     * request is NOT sent automatically — the user confirms it.
     */
    function prefillTask(taskId, mode) {
        const task = QueueState.tasks.find(function (t) { return t.id === taskId; });
        if (!task) return Promise.resolve();

        return apiFetch('/api/tasks/' + encodeURIComponent(taskId) + '/prefill')
            .then(function (res) {
                if (!res || !res.ok) throw new Error((res && res.error) || '读取任务参数失败');
                const payload = mode === 'edit' ? res.edit : res.prefill;
                const bar = window.MagpieInputBar;
                if (!bar || typeof bar.prefill !== 'function') {
                    toast('输入栏尚未就绪', 'error');
                    return;
                }
                bar.prefill(payload);
                toast('已回填到底部输入框，请手动发送');
            })
            .catch(function (err) {
                toast(err.message || '回填失败', 'error');
            });
    }

    // ── Filtering ─────────────────────────────────────────────────────

    function visibleTasks() {
        const query = QueueState.filter.trim().toLowerCase();
        return QueueState.tasks.filter((task) => {
            if (QueueState.tab === 'active' && ACTIVE_STATUSES.indexOf(task.status) < 0) return false;
            if (QueueState.tab === 'failed' && task.status !== 'failed') return false;
            if (QueueState.tab === 'completed' && task.status !== 'completed') return false;
            if (QueueState.tab === 'archived' && !task.archived) return false;
            if (QueueState.tab !== 'archived' && task.archived) return false;
            if (query && !taskMatchesQuery(task, query)) return false;
            return true;
        });
    }

    // ── The geometry of the virtualised list ───────────────────────────
    //
    // The rows are content-driven: a card with a one-line prompt is
    // short, a card with an error block or a progress bar is tall. The
    // list therefore *measures* the rows it paints and remembers the
    // measurements, and everything geometric — which rows are inside the
    // viewport, how tall the two spacers are, where a row sits — is
    // computed from those measurements.
    //
    // A row that was never painted has no measurement. Its height is
    // *estimated* as the average of the rows that were measured, so the
    // estimate improves the more of the list the user scrolls through.

    /**
     * The height of one row — the measured one, or the estimate.
     *
     * @param {object} task the task the row shows
     */
    function rowHeight(task) {
        const measured = QueueState.rowHeights.get(task.id);
        if (typeof measured === 'number' && measured > 0) return measured;
        // A row that was never painted is assumed to have the average
        // height of the rows that were — the estimate gets better the
        // more of the list the user has scrolled through.
        return QueueState.avgRowHeight || DEFAULT_ROW_HEIGHT;
    }

    /**
     * The offset of a row inside the list — the distance from the top of
     * the list to the top of that row.
     *
     * The offset of row ``n`` is the sum of the heights of all the rows
     * before it, plus the gap between them.
     */
    function rowOffset(tasks, index) {
        let offset = 0;
        for (let i = 0; i < index; i++) {
            offset += rowHeight(tasks[i]) + TASK_ITEM_GAP;
        }
        return offset;
    }

    /**
     * The first row that is inside (or just below) the viewport.
     *
     * The search is a linear walk over the rows — the list is at most a
     * few hundred rows long, so the walk is cheap, and it is exact.
     */
    function firstVisibleRow(tasks, scrollTop) {
        let offset = 0;
        for (let i = 0; i < tasks.length; i++) {
            const height = rowHeight(tasks[i]);
            if (offset + height >= scrollTop) return i;
            offset += height + TASK_ITEM_GAP;
        }
        return Math.max(0, tasks.length - 1);
    }

    /**
     * The geometry of the virtual list — which rows are painted and how
     * tall the two spacers are.
     *
     * Everything is computed from the measured heights, so the window
     * and the scrollbar can never drift apart.
     *
     * @param {object[]} tasks the visible tasks
     * @param {number} scrollTop the offset of the list
     * @param {number} viewport the height of the viewport
     * @returns {object} the window and the two spacers
     */
    function computeGeometry(tasks, scrollTop, viewport) {
        // The first row that is inside the viewport, and the number of
        // rows that fit into it. The window is padded on both sides, so
        // a row that is half-scrolled is already painted.
        const start = Math.max(0, firstVisibleRow(tasks, scrollTop) - OVERSCAN_COUNT);
        let end = start;
        let offset = rowOffset(tasks, start);
        while (end < tasks.length && offset < scrollTop + viewport) {
            offset += rowHeight(tasks[end]) + TASK_ITEM_GAP;
            end++;
        }
        end = Math.min(tasks.length, end + OVERSCAN_COUNT);
        if (end <= start) end = Math.min(tasks.length, start + 1);

        // The two spacers reproduce the height of the rows that are not
        // painted, so the scrollbar has the length of the *whole* list.
        //
        // The gap between two rows lives *inside* the row block (see the
        // CSS), so the top spacer holds the heights of the rows before
        // the window and the gap that separates the last of them from
        // the first painted row; the bottom spacer holds the heights of
        // the rows after the window and the gap that separates the last
        // painted row from the first of them.
        let topSpacer = 0;
        for (let i = 0; i < start; i++) {
            topSpacer += rowHeight(tasks[i]) + TASK_ITEM_GAP;
        }
        let bottomSpacer = 0;
        for (let i = end; i < tasks.length; i++) {
            bottomSpacer += rowHeight(tasks[i]);
        }
        // The gap in front of the first unpainted row and the gaps
        // between the unpainted rows. The last row of the list has no
        // row after it, so it has no trailing gap — counting it would
        // leave the list a few pixels too tall and the bottom of the
        // list would show an empty strip.
        const bottomRows = tasks.length - end;
        if (bottomRows > 0) bottomSpacer += bottomRows * TASK_ITEM_GAP;

        return { start: start, end: end, topSpacer: topSpacer, bottomSpacer: bottomSpacer };
    }

    /**
     * OpenTu DialogTaskList.tsx ``taskMatchesQuery`` — the search haystack.
     *
     * Besides the prompt and the model, OpenTu also searches the batch
     * linkage, the result format and the pixel size of the image, so a
     * task can be found by "1024x1024" or by its batch number.
     */
    function taskMatchesQuery(task, query) {
        if (!query) return true;
        const params = task.params || {};
        const result = task.result || {};
        const parts = [
            task.prompt,
            task.model,
            task.providerName,
            task.error,
            task.id,
            task.status,
            params.prompt,
            params.model,
            params.size,
            params.aspectRatio,
            params.resolution,
            params.quality,
            params.format,
            params.batchId,
            task.batchId,
            result.format,
        ];
        if (task.batchIndex) parts.push(String(task.batchIndex));
        if (task.batchTotal) parts.push(String(task.batchTotal));

        // The pixel size of the result (or the requested one). OpenTu writes
        // it with a multiplication sign, but a user searching for
        // "1024x1024" expects the ASCII spelling to match as well.
        const sizeLabel = taskSizeLabel(task);
        if (sizeLabel) {
            parts.push(sizeLabel);
            parts.push(sizeLabel.replace(/×/g, 'x'));
        }

        const haystack = parts.filter(Boolean).join(' ').toLowerCase();
        return haystack.indexOf(query) >= 0;
    }

    /**
     * The counter of one tab.
     *
     * The numbers come from the server (the ``counts`` payload of the list
     * answer and of every task event), NOT from a tally of
     * ``QueueState.tasks``.
     *
     * A local tally is wrong in two ways:
     *
     *   * The browser only ever holds one *page* of rows (200 by default),
     *     so the number would be the size of the page and not the size of
     *     the queue.
     *   * The 「历史」 tab counts the *archived* rows, and those are never
     *     in the local list at all — the list is fetched with
     *     ``archived=0``. A local tally therefore reported **0** for
     *     「历史」 no matter how many rows the server had archived.
     */
    function countFor(tab) {
        const counts = QueueState.counts || {};
        const value = counts[tab];
        return typeof value === 'number' && isFinite(value) ? value : 0;
    }

    /**
     * Adopt the tab counters the server reported.
     *
     * The counters come with a ``revision`` — the list answer and the
     * event stream are two independent channels, so their snapshots are
     * taken at different moments. A snapshot that is *older* than the one
     * already on the screen is dropped: otherwise a late frame would walk
     * the numbers backwards and the 「历史」 tab would suddenly show fewer
     * archived tasks than it did a second ago.
     *
     * A frame that carries no counters at all (an older server, or a
     * frame that was published before the counters were attached) leaves
     * the current numbers alone — guessing would put a wrong number on the
     * screen.
     */
    function applyCounts(counts, revision) {
        if (!counts || typeof counts !== 'object') return false;

        // A revision is only trusted when it is newer than the one that is
        // on the screen. Without a revision (an older server) the counters
        // are taken as they are — there is nothing to compare them with.
        if (typeof revision === 'number' && isFinite(revision)) {
            if (QueueState.countsRevision !== null &&
                revision <= QueueState.countsRevision) {
                return false;
            }
            QueueState.countsRevision = revision;
        }

        let changed = false;
        Object.keys(QueueState.counts).forEach((key) => {
            const value = counts[key];
            if (typeof value === 'number' && isFinite(value) && value >= 0) {
                if (QueueState.counts[key] !== value) {
                    QueueState.counts[key] = value;
                    changed = true;
                }
            }
        });
        return changed;
    }

    // ── Rendering ─────────────────────────────────────────────────────

    function render() {
        renderTabs();
        renderFilters();
        renderBatchActions();
        renderList();
    }

    function renderTabs() {
        const host = el('tqTabs');
        if (!host) return;
        host.innerHTML = TABS.map((tab) => {
            const count = countFor(tab.key);
            const label = tab.key === 'archived' ? '历史' : tab.label;
            return '<button class="tq-tab' + (QueueState.tab === tab.key ? ' tq-tab--active' : '') +
                '" data-tq-tab="' + tab.key + '">' + esc(label) +
                '<span class="tq-tab__count">' + count + '</span></button>';
        }).join('');
        host.querySelectorAll('[data-tq-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                QueueState.tab = btn.dataset.tqTab;
                QueueState.includeArchived = QueueState.tab === 'archived';
                // The scroll offset belongs to the view it was made in.
                // The next view has other rows and another height, so a
                // leftover offset would put the virtual window in the
                // wrong place — the list would look empty (or cut in half)
                // until the user scrolled.
                QueueState.scrollTop = 0;
                saveQueueState();
                render();
                // The list always holds the rows of the *current* view: the
                // 「历史」 tab asks for the archived rows alone and every
                // other tab asks for the live ones. Switching the view
                // therefore always needs a fresh list — without the reload
                // the browser would keep showing the rows of the view it
                // just left (the archived ones), and the tab would look
                // empty until the next poll.
                loadTasks();
            });
        });
    }

    /**
     * The toolbar row — the search field and the multi-select toggle on
     * one line, with the "清除失败" button at the far right.
     *
     * OpenTu TaskQueuePanel.tsx:561-647 puts the search field first,
     * then the 多选 / 退出 toggle, and closes the row with the
     * "清除失败" button (``.task-queue-panel__clear-btn``).
     *
     * The type filter row (全部 / 图片 / 视频 / 角色) that OpenTu shows
     * here is not rendered — Magpie's queue only holds image tasks, so
     * the row was noise.
     */
    function renderFilters() {
        const host = el('tqFilters');
        if (!host) return;

        // The search field must survive the re-render the SSE events
        // trigger, otherwise a query is lost the moment a task updates.
        const active = document.activeElement;
        const keepFocus = !!(active && active.id === 'tqSearch' && host.contains(active));
        const caret = keepFocus ? [active.selectionStart, active.selectionEnd] : null;

        host.innerHTML =
            '<div class="tq-search-wrap">' +
            '<span class="tq-search-icon">' + icon('search', 12) + '</span>' +
            '<input class="tq-search-input" id="tqSearch" type="text" placeholder="搜索提示词 / 模型" value="' +
            esc(QueueState.filter) + '">' +
            '</div>' +
            // OpenTu groups the 多选 toggle and the 清除失败 button in a
            // `__filter-actions` row that closes the toolbar
            // (TaskQueuePanel.tsx:621-647, task-queue.scss:79-84).
            '<div class="tq-filter-actions">' +
            // The multi-select toggle — OpenTu renders it as a labelled
            // button ("多选" / "退出").
            '<button class="tq-batch__toggle' + (QueueState.selectionMode ? ' tq-batch__toggle--active' : '') +
            '" data-tq-batch-toggle="1" title="' + (QueueState.selectionMode ? '退出多选' : '批量操作') + '">' +
            icon('check-double', 13) +
            '<span>' + (QueueState.selectionMode ? '退出' : '多选') + '</span>' +
            '</button>' +
            // OpenTu's "清除失败" button (.task-queue-panel__clear-btn) —
            // a plain delete icon. It is always there, so the action is
            // discoverable before a task fails.
            (!QueueState.selectionMode
                ? '<button class="tq-batch__clear" data-tq-batch="clear-failed" title="清除失败">' +
                  icon('delete', 13) + '</button>'
                : '') +
            '</div>';

        const toggle = host.querySelector('[data-tq-batch-toggle]');
        if (toggle) {
            toggle.addEventListener('click', () => {
                QueueState.selectionMode = !QueueState.selectionMode;
                if (!QueueState.selectionMode) QueueState.selectedTaskIds.clear();
                render();
            });
        }

        const clear = host.querySelector('[data-tq-batch="clear-failed"]');
        if (clear) {
            clear.addEventListener('click', () => {
                const failedCount = countFor('failed');
                if (!failedCount) {
                    toast('没有失败任务可清除');
                    return;
                }
                askConfirm('确定要清除所有失败的任务吗？', {
                    body: '失败的任务记录会被移除，此操作无法撤销。',
                    okText: '清除',
                    cancelText: '取消',
                    danger: true,
                }).then((ok) => {
                    if (!ok) return;
                    clearByStatus(['failed'], '失败任务').catch((err) => toast(err.message, 'error'));
                });
            });
        }

        const search = el('tqSearch');
        if (search) {
            search.addEventListener('input', () => {
                QueueState.filter = search.value || '';
                saveQueueState();
                renderList();
            });
            if (keepFocus) {
                search.focus();
                if (caret) {
                    try { search.setSelectionRange(caret[0], caret[1]); } catch (err) { /* noop */ }
                }
            }
        }
    }

    /**
     * OpenTu TaskQueuePanel.tsx ``.task-queue-panel__batch-actions`` —
     * the multi-select bar that appears when the user starts picking tasks.
     *
     * The 多选 / 退出 toggle itself lives in the toolbar row (renderFilters);
     * this row only carries what the selection enables: the "select all"
     * checkbox, the "已选 X / Y" counter and the batch buttons, each with
     * the number of affected tasks.
     *
     * The row stays empty (and therefore collapses) while no selection is
     * running, so the toolbar keeps a single line until 多选 is clicked.
     */
    function renderBatchActions() {
        const host = el('tqBatchActions');
        if (!host) return;
        const selected = QueueState.selectedTaskIds;
        const visible = visibleTasks();
        const allSelected = visible.length > 0 && visible.every((t) => selected.has(t.id));
        // The tasks of the *current* view that are selected.
        //
        // The selection is scoped to the view: a task that was selected on
        // another tab is not in the view any more, so it must not be
        // counted — "已选 5 / 3" is a contradiction the user cannot act
        // on, and a batch button that reported five tasks while it acted
        // on three is worse.
        const selectedTasks = visible.filter((t) => selected.has(t.id));
        const selectedActiveCount = selectedTasks.filter(
            (t) => ACTIVE_STATUSES.indexOf(t.status) >= 0).length;
        const selectedRetryableCount = selectedTasks.filter(
            (t) => RETRYABLE_STATUSES.indexOf(t.status) >= 0).length;

        host.classList.toggle('tq-batch--active', QueueState.selectionMode);
        host.innerHTML = QueueState.selectionMode
            ? '<label class="tq-batch__select">' +
              '<input type="checkbox" data-tq-select-all' + (allSelected ? ' checked' : '') + '>' +
              '</label>' +
              '<span class="tq-batch__count">已选 ' + selectedTasks.length + ' / ' + visible.length + '</span>' +
              '<div class="tq-batch__buttons">' +
              (selectedActiveCount
                  ? '<button class="tq-batch__btn" data-tq-batch="cancel">' + icon('pause-circle', 13) +
                    '<span>取消 (' + selectedActiveCount + ')</span></button>'
                  : '') +
              (selectedRetryableCount
                  ? '<button class="tq-batch__btn" data-tq-batch="retry">' + icon('refresh', 13) +
                    '<span>重试 (' + selectedRetryableCount + ')</span></button>'
                  : '') +
              '<button class="tq-batch__btn tq-batch__btn--danger" data-tq-batch="delete">' +
              icon('delete', 13) + '<span>删除 (' + selectedTasks.length + ')</span></button>' +
              '</div>'
            : '';

        const selectAll = host.querySelector('[data-tq-select-all]');
        if (selectAll) {
            selectAll.addEventListener('change', () => {
                if (selectAll.checked) {
                    visible.forEach((t) => QueueState.selectedTaskIds.add(t.id));
                } else {
                    visible.forEach((t) => QueueState.selectedTaskIds.delete(t.id));
                }
                renderBatchActions();
                renderList();
            });
        }

        host.querySelectorAll('[data-tq-batch]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const action = btn.dataset.tqBatch;
                // The batch acts on the tasks of the *current* view that are
                // selected — the same set the counter and the button
                // labels report. Acting on a stale selection from another
                // tab would touch rows the user cannot see.
                const ids = visibleTasks()
                    .filter((t) => QueueState.selectedTaskIds.has(t.id))
                    .map((t) => t.id);
                if (!ids.length) {
                    toast('请先选择任务', 'warn');
                    return;
                }
                if (action !== 'delete') {
                    const request = action === 'retry' ? batchRetry : batchCancel;
                    request(ids).catch((err) => toast(err.message, 'error'));
                    return;
                }
                askConfirm('确定删除选中的 ' + ids.length + ' 个任务？', {
                    body: '任务记录会被移除，这一步无法撤销。',
                    okText: '删除',
                    cancelText: '取消',
                    danger: true,
                }).then((ok) => {
                    if (!ok) return;
                    batchDelete(ids).catch((err) => toast(err.message, 'error'));
                });
            });
        });
    }

    function renderList() {
        const host = el('tqList');
        if (!host) return;

        // A short list is rendered in full — it has no spacers, so it
        // must not claim the scrollbar (and the class would give it a
        // scroll container it does not need).
        //
        // The virtual container is dropped with it: it is a child of the
        // host, so replacing the host's content detaches it. The next
        // virtual render builds a fresh one.
        function renderPlain() {
            host.classList.remove('tq-list--virtual');
            QueueState.vlistEl = null;
            QueueState.vlistTasks = null;
            QueueState.scrollTop = 0;
            host.innerHTML = tasks.map(renderTaskItem).join('');
            bindTaskActions(host);
        }

        if (!QueueState.loaded) {
            host.classList.remove('tq-list--virtual');
            QueueState.vlistEl = null;
            QueueState.vlistTasks = null;
            host.innerHTML = '<div class="tq-empty">正在加载队列…</div>';
            return;
        }
        if (QueueState.error) {
            host.classList.remove('tq-list--virtual');
            QueueState.vlistEl = null;
            QueueState.vlistTasks = null;
            host.innerHTML = '<div class="tq-empty tq-empty--error">' + esc(QueueState.error) + '</div>';
            return;
        }
        const tasks = visibleTasks();
        if (!tasks.length) {
            host.classList.remove('tq-list--virtual');
            QueueState.vlistEl = null;
            QueueState.vlistTasks = null;
            QueueState.scrollTop = 0;
            host.innerHTML = '<div class="tq-empty">暂无任务</div>';
            return;
        }

        // OpenTu VirtualTaskList.tsx — only virtualise once the list is long
        // enough for the windowing to pay for itself.
        if (tasks.length > VIRTUALIZATION_THRESHOLD) {
            renderVirtualList(host, tasks);
        } else {
            renderPlain();
        }
    }

    /**
     * Windowed rendering of a long task list (OpenTu VirtualTaskList.tsx).
     * Only the rows inside the viewport are painted; the rest are represented
     * by two spacer rows so the scrollbar keeps the right height.
     */
    function renderVirtualList(host, tasks) {
        // The class turns the list into a scroll container of its own.
        //
        // Without it the CSS rule that gives ``.tq-vlist`` its own
        // scrollbar (``.tq-list.tq-list--virtual > .tq-vlist``) does not
        // apply: the whole island scrolls instead, the virtual window
        // never learns about the scroll offset, and every row below the
        // first screen stays blank.
        host.classList.add('tq-list--virtual');

        // The scroll container is kept across re-renders.
        //
        // It used to be rebuilt from scratch every time — the rows were
        // written into a brand new ``.tq-vlist`` — and the offset was
        // written back into that new element. Writing the offset back
        // makes the browser fire a ``scroll`` event, which called this
        // function again, which rebuilt the list again… an endless loop
        // that rebuilt the list on every single frame and left the panel
        // completely unresponsive.
        //
        // The flag that was supposed to stop the loop could not: the
        // ``scroll`` event arrives *after* the flag was cleared, so it
        // never saw it.
        //
        // Keeping the container alive removes the whole problem: the
        // offset never has to be written back, and the scroll handler is
        // bound exactly once.
        let vlist = QueueState.vlistEl;
        if (!vlist || !vlist.isConnected || vlist.parentElement !== host) {
            vlist = document.createElement('div');
            vlist.className = 'tq-vlist';
            vlist.setAttribute('data-tq-vlist', '1');
            host.innerHTML = '';
            host.appendChild(vlist);
            QueueState.vlistEl = vlist;

            // A brand new container starts at the top, so the offset the
            // list is supposed to be at has to be written into it.
            //
            // Writing it fires a ``scroll`` event of its own, and that
            // event would rebuild the window and write the offset back
            // again — an endless loop that rebuilt the list on every
            // single frame and left the panel completely unresponsive.
            //
            // The flag tells the scroll handler that this write is
            // deliberate, so it does not start another round.
            if (QueueState.scrollTop > 0) {
                QueueState.restoringScroll = true;
                vlist.scrollTop = QueueState.scrollTop;
                QueueState.restoringScroll = false;
            }

            vlist.addEventListener('scroll', () => {
                // A deliberate write of the offset must not start another
                // round — see ``restoringScroll``.
                if (QueueState.restoringScroll) return;
                // The offset of the container is the offset of the list.
                // It is read here — never written — so no feedback loop
                // can start.
                QueueState.scrollTop = vlist.scrollTop;
                const current = QueueState.vlistTasks;
                if (current) renderVirtualList(host, current);
            });
        }
        QueueState.vlistTasks = tasks;
        // Every paint gets its own number, so a measurement that was
        // scheduled for an older paint can be recognised as stale.
        QueueState.vlistGeneration += 1;

        const viewport = vlist.clientHeight || host.clientHeight || 600;

        // The rows are content-driven, so their heights are *measured*
        // rather than assumed. The measurements of the rows that were
        // painted are remembered (``QueueState.rowHeights``), and the
        // geometry of the list is computed from them.
        //
        // A measurement is only valid for the width it was taken at — a
        // narrow card is taller than a wide one, because the prompt
        // wraps differently. A change of width therefore throws the
        // measurements away.
        const width = vlist.clientWidth || 0;
        if (QueueState.rowHeightsWidth !== width) {
            QueueState.rowHeights.clear();
            QueueState.rowHeightsWidth = width;
        }

        // The geometry of the list — which rows are painted and how tall
        // the two spacers are. It is computed from the measured heights,
        // so the window and the scrollbar can never drift apart.
        const geometry = computeGeometry(tasks, QueueState.scrollTop, viewport);
        const start = geometry.start;
        const end = geometry.end;
        const topSpacer = geometry.topSpacer;
        const bottomSpacer = geometry.bottomSpacer;

        // Only the rows are replaced — the container (and with it the
        // scroll offset and the scrollbar) stays untouched.
        vlist.innerHTML =
            '<div class="tq-vlist__spacer" style="height:' + topSpacer + 'px"></div>' +
            '<div class="tq-vlist__rows">' +
            tasks.slice(start, end).map(renderTaskItem).join('') +
            '</div>' +
            (bottomSpacer > 0
                ? '<div class="tq-vlist__spacer" style="height:' + bottomSpacer + 'px"></div>'
                : '');

        bindTaskActions(host);

        // The rows are measured *after* they are painted — the height of
        // a card is only known once the browser has laid it out. The
        // measurement feeds back into the geometry above, so the list is
        // painted once more with the correct spacers.
        scheduleMeasurement(host, tasks, start);
    }

    /**
     * Measure the rows that were just painted and remember their heights.
     *
     * The rows are content-driven, so their heights are only known after
     * the browser has laid them out. The measurement is what keeps the
     * scrollbar in step with the window: without it the geometry would
     * rely on an estimate and the list would drift.
     *
     * The measurement happens in a frame of its own, so the reading of
     * the heights does not happen in the middle of the paint.
     */
    function scheduleMeasurement(host, tasks, start) {
        if (QueueState.measureFrame) cancelAnimationFrame(QueueState.measureFrame);
        const generation = QueueState.vlistGeneration;
        QueueState.measureFrame = requestAnimationFrame(() => {
            QueueState.measureFrame = null;
            const vlist = QueueState.vlistEl;
            if (!vlist || !vlist.isConnected) return;
            // The list may have been painted again in the meantime — the
            // measurement would belong to a list that is not there any
            // more.
            if (QueueState.vlistGeneration !== generation) return;

            const viewport = vlist.clientHeight || host.clientHeight || 600;

            // The geometry as it was painted — before the new measurements
            // are taken into account. It is the reference the new
            // geometry is compared against.
            const before = computeGeometry(tasks, QueueState.scrollTop, viewport);

            const nodes = vlist.querySelectorAll('.tq-vlist__rows > .tq-item');
            nodes.forEach((node, i) => {
                const task = tasks[start + i];
                if (!task) return;
                const height = node.getBoundingClientRect().height;
                if (!height) return;
                QueueState.rowHeights.set(task.id, Math.round(height));
            });

            // The average of the measurements is the estimate for the
            // rows that were never painted.
            let sum = 0;
            QueueState.rowHeights.forEach((value) => { sum += value; });
            QueueState.avgRowHeight = QueueState.rowHeights.size
                ? sum / QueueState.rowHeights.size
                : 0;

            // The geometry is computed again with the new measurements. If
            // it did not change, the list is already correct and the
            // measurement is done.
            const after = computeGeometry(tasks, QueueState.scrollTop, viewport);
            if (before.topSpacer === after.topSpacer &&
                before.bottomSpacer === after.bottomSpacer &&
                before.start === after.start &&
                before.end === after.end) {
                return;
            }

            // The rows *before* the window were never painted, so their
            // heights are the estimate — and the estimate just changed.
            // The offset of the list is corrected by the difference, so
            // the row the user is looking at does not jump when the rows
            // above it turn out to be a different height than they were
            // estimated to be.
            const drift = after.topSpacer - before.topSpacer;
            if (drift && vlist.scrollTop > 0) {
                QueueState.restoringScroll = true;
                vlist.scrollTop += drift;
                QueueState.scrollTop = vlist.scrollTop;
                QueueState.restoringScroll = false;
            }
            renderVirtualList(host, tasks);
        });
    }

    /**
     * The progress overlay of a running task.
     *
     * Ported from OpenTu's ``TaskProgressOverlay``
     * (components/task-queue/TaskProgressOverlay.tsx:181-209 and
     * task-progress-overlay.scss). The overlay fills the preview box and
     * carries:
     *
     *   • the warm gradient background with the pulsing halo and the
     *     dotted texture
     *   • the ring with the percentage and the phase copy
     *   • the bar at the bottom of the box
     *
     * The ring and the copy come from the shared ``task-progress.js``
     * module, so the queue and the gallery card always agree on the
     * number.
     */
    function renderProgressOverlay(task) {
        const progress = Progress.resolveTaskDisplayProgress(task);
        const statusText = Progress.resolveStatusText(task, progress);

        // OpenTu's overlay always draws the ring in the ``determinate``
        // mode — the percentage is the whole point of the overlay
        // (TaskProgressOverlay.tsx:193-199). The violet accent of a video
        // or an audio task comes from the overlay's own class, not from
        // the tone of the display.
        //
        // A task that reports **no** progress (a video or an audio task
        // without a percentage) gets the indeterminate pulse instead of a
        // hard 0% — 0% would claim the task has just started, which is
        // not true.
        const display = Progress.renderProgressDisplay({
            progress: progress === null ? 0 : progress,
            progressMode: progress === null ? 'indeterminate' : 'determinate',
            statusText: statusText,
            tone: 'default',
            compact: true,
            className: 'tpo__progress',
        });

        const classes = ['tpo'];
        if (task.type === 'video' || task.type === 'audio') classes.push('tpo--video');

        return (
            '<div class="' + classes.join(' ') + '" data-tq-progress-id="' + esc(task.id) + '">' +
            '<div class="tpo__backdrop"></div>' +
            '<div class="tpo__pulse"></div>' +
            '<div class="tpo__dots"></div>' +
            '<div class="tpo__content">' + display + '</div>' +
            '<div class="tpo__bar"><div class="tpo__bar-fill" style="width:' +
            Math.round(progress || 0) + '%"></div></div>' +
            '</div>'
        );
    }

    function renderTaskItem(task) {
        const status = task.status || 'pending';
        const isActive = ACTIVE_STATUSES.indexOf(status) >= 0;
        const isFailed = status === 'failed';
        const isDone = status === 'completed';
        const progress = Math.max(0, Math.min(100, Number(task.progress) || 0));
        const selected = QueueState.selectedTaskIds.has(task.id);
        const slot = batchDisplayIndex(task);

        let preview;
        if (isDone && task.imageId) {
            // OpenTu TaskItem.tsx:637-651 — the preview of a finished
            // image is clickable and opens the full preview
            // (handlePreviewClick). The click is stopped from bubbling,
            // so the item itself is not selected at the same time.
            preview = '<div class="tq-item__preview tq-item__preview--clickable" ' +
                'data-tq-action="view" data-tq-id="' + esc(task.id) + '" ' +
                'role="button" tabindex="0" title="查看大图">' +
                '<img src="/api/thumb/' + task.imageId +
                '?w=240" alt="" loading="lazy" decoding="async"></div>';
        } else if (isDone && mediaUrl(task)) {
            preview = '<div class="tq-item__preview tq-item__preview--media">' +
                esc(TYPE_LABELS[task.type] || '结果') + '</div>';
        } else if (isDone && !task.imageId && !mediaUrl(task)) {
            const deletedResult = task.resultDeleted
                ? { label: '结果已删除', title: '结果图已删除，可重新生成' }
                : { label: '结果丢失', title: '结果图未进入图库，可重新生成' };
            preview = `<div class="tq-item__preview tq-item__preview--deleted" ` +
                `title="${esc(deletedResult.title)}">` +
                icon('image', 21) + `<span>${esc(deletedResult.label)}</span></div>`;
        } else if (isFailed) {
            // OpenTu TaskItem.tsx renders a "生成失败" placeholder with the
            // CloseCircleIcon.
            preview = '<div class="tq-item__preview tq-item__preview--failed">' +
                icon('close-circle', 24) + '<span>生成失败</span></div>';
        } else if (isActive) {
            // OpenTu overlays the progress on the preview while the task
            // runs — the ring with the percentage, the phase copy and the
            // bar at the bottom (TaskProgressOverlay.tsx).
            preview = renderProgressOverlay(task);
        } else {
            preview = '<div class="tq-item__preview tq-item__preview--pending">' +
                (TYPE_LABELS[task.type] || '任务') + '</div>';
        }

        // ── Action buttons (OpenTu TaskItem.tsx) ──────────────────────
        //
        // OpenTu lays the actions out as a row of small icon buttons
        // (`.task-item__secondary-actions`) followed by ONE orange primary
        // button (`.task-item__primary-action`). The icons are:
        //
        //   下载   — completed tasks that produced a file
        //   编辑   — image / video tasks (text and audio are excluded)
        //   再次生成 — image tasks only ("以当前提示词再次生成")
        //   取消   — tasks that are still running
        //   删除   — always
        //
        // and the primary button is 插入 (completed) or 重试 (failed).

        const isTextTask = task.type === 'text';
        const isAudioTask = task.type === 'audio';
        const isImageTask = task.type === 'image';
        const resultDeleted = status === 'completed' && !task.imageId && !mediaUrl(task);
        const isRetryable = RETRYABLE_STATUSES.indexOf(status) >= 0 || resultDeleted;
        const result = task.result || {};
        // The text of a finished text task — OpenTu's 复制歌词 button copies
        // exactly this.
        const copyableText = result.text || result.chatResponse || result.lyrics || '';

        const secondary = [];

        // 下载 — OpenTu shows it for every completed task with a result URL.
        if (isDone && (result.url || mediaUrl(task) || task.imageId)) {
            secondary.push(iconButton('download', '下载', task.id, 'download'));
        }
        // 复制 — OpenTu shows it for completed tasks that produced text
        // (lyrics / chat answers).
        if (isDone && copyableText) {
            secondary.push(iconButton('copy', '复制文本', task.id, 'copy'));
        }
        // 编辑 — OpenTu hides it for character / audio / chat tasks.
        if (!isAudioTask && !isTextTask) {
            secondary.push(iconButton('edit', '编辑', task.id, 'edit'));
        }
        // 再次生成 — OpenTu restricts it to image tasks.
        if (isImageTask) {
            secondary.push(iconButton('refresh', '以当前提示词再次生成', task.id, 'regenerate'));
        }
        // 取消 — only while the task is still running.
        if (isActive) {
            secondary.push(iconButton('pause-circle', '取消', task.id, 'cancel'));
        }
        // 提前重试 — only for a 「疑似卡住」 task (阶段二.3).
        //
        // The task is still running, so the ordinary 重试 button is not
        // offered; this one says what it does: it gives up on the wait
        // and starts over.
        if (isActive && taskIsStalled(task)) {
            secondary.push(iconButton('refresh', '提前重试（不再等待）',
                task.id, 'retry-stalled'));
        }
        // 删除 — always available.
        secondary.push(iconButton('delete', '删除', task.id, 'delete', 'tq-item__delete-btn'));

        // The primary button — OpenTu shows 插入 for a finished task that
        // produced something, and 重试 for a failed / cancelled one.
        let primary = '';
        if (isDone && ((result.url || result.chatResponse || copyableText || task.imageId) && !isAudioTask)) {
            primary = '<button class="tq-item__primary-action" data-tq-action="insert" ' +
                'data-tq-id="' + esc(task.id) + '">插入</button>';
        } else if (isDone && isAudioTask && copyableText) {
            primary = '<button class="tq-item__primary-action" data-tq-action="insert" ' +
                'data-tq-id="' + esc(task.id) + '">插入</button>';
        } else if (isRetryable) {
            primary = '<button class="tq-item__primary-action" data-tq-action="retry" ' +
                'data-tq-id="' + esc(task.id) + '">' + (resultDeleted ? '重新生成' : '重试') + '</button>';
        }

        const actions = '<div class="tq-item__actions">' +
            '<div class="tq-item__secondary-actions">' + secondary.join('') + '</div>' +
            primary + '</div>';

        // The failure block — OpenTu ``getImageFailureDetails``
        // (image-error-details.ts:165-216): the row shows the short
        // message, and the raw provider answer is behind a toggle. The
        // raw answer used to be pasted into the row, so a 400 showed up
        // as a wall of provider JSON.
        const errorBlock = isFailed && task.error
            ? renderErrorBlock(task)
            : '';

        // The progress bar below the meta row — OpenTu shows it for
        // video, audio and chat tasks only, and it tracks the *real*
        // progress the API reports (TaskItem.tsx:920-935). An image
        // task carries its progress in the overlay on the preview, so
        // it needs no second bar.
        const showProgressBar = isActive && (
            task.type === 'video' ||
            task.type === 'audio' ||
            (task.type === 'text' && typeof task.progress === 'number')
        );
        const progressBar = showProgressBar
            ? '<div class="tq-item__progress"><div class="tq-item__progress-fill" style="width:' + progress + '%"></div></div>'
            : '';

        const checkbox = QueueState.selectionMode
            ? '<label class="tq-item__checkbox">' +
              '<input type="checkbox" data-tq-select="' + esc(task.id) + '"' + (selected ? ' checked' : '') + '>' +
              '</label>'
            : '';

        // The batch slot — OpenTu shows "批量 1/1" for every task that
        // carries a batch linkage, even when the batch holds a single
        // output (TaskItem.tsx renders it whenever ``batchTotal`` is a
        // number).
        const slotTag = (slot !== null && task.batchId && task.batchTotal >= 1)
            ? '<span class="tq-tag tq-tag--batch">批量 ' + slot + '/' + task.batchTotal + '</span>'
            : '';
        const context = task.resultDeleted
            ? {surface: 'preview'}
            : (task.params && task.params.generationContext);
        const sourceTag = task.sourceLabel
            ? '<span class="tq-tag">' + esc(task.sourceLabel) + '</span>'
            : (context && context.surface === 'preview'
                ? '<span class="tq-tag">预览编辑</span>'
                : '<span class="tq-tag">图库生成</span>');
        const deletedResult = status === 'completed' && !task.imageId && !mediaUrl(task);
        const deletedResultTag = deletedResult
            ? `<span class="tq-tag tq-tag--deleted" title="${esc(task.resultDeleted ? '结果图已删除，可重新生成' : '结果图未进入图库，可重新生成')}">${esc(task.resultDeleted ? '结果已删除' : '结果丢失')}</span>`
            : '';

        // The meta row — OpenTu TaskItem.tsx renders the status, the model
        // and the type-specific metadata as tags, followed by the creation
        // time and the execution duration.
        const params = task.params || {};
        const sizeLabel = taskSizeLabel(task);
        const durationLabel = taskDuration(task);

        // OpenTu shows the requested duration of a video as a tag.
        const durationTag = (task.type === 'video' && params.duration)
            ? '<span class="tq-tag">' + esc(String(params.duration)) + 's</span>'
            : '';
        // OpenTu shows the length of the produced audio clip as a tag
        // (``formatAudioDuration`` — "m:ss").
        const audioDurationTag = (task.type === 'audio' && result.duration)
            ? '<span class="tq-tag">' + esc(formatAudioDuration(result.duration)) + '</span>'
            : '';
        // OpenTu shows the resolution tier of an image (1k / 2k / 4k).
        const resolutionTag = (task.type === 'image' && params.resolution)
            ? '<span class="tq-tag">' + esc(String(params.resolution).toUpperCase()) + '</span>'
            : '';

        // The details row — OpenTu TaskItem.tsx renders the creation time,
        // the execution duration, the pixel size and the result link on one
        // line, separated by a middle dot
        // ("2026-10-23 17:51:41 · 42s · 1024×1454 · 打开链接").
        //
        // The duration of a *running* task counts up, so it carries the
        // task id and is refreshed by the ticker.
        const detailParts = [];
        if (formatTime(task.createdAt)) {
            detailParts.push({ kind: 'time', text: formatTime(task.createdAt) });
        }
        if (durationLabel) {
            detailParts.push({ kind: 'duration', text: durationLabel });
        }
        if (sizeLabel) {
            detailParts.push({ kind: 'size', text: sizeLabel });
        }
        if (task.type === 'audio' && result.duration) {
            detailParts.push({ kind: 'size', text: formatAudioDuration(result.duration) });
        }

        // The link to the result — OpenTu puts it at the end of the details
        // row. A result that lives at an upstream URL is opened in a new
        // tab ("· 打开链接"), a result that only lives in the library is
        // previewed ("· 打开预览") and an audio clip is played.
        //
        // The upstream link is a real ``<a>`` element, so the browser opens
        // it on its own — it deliberately carries no ``data-tq-action``,
        // which would open the same URL a second time.
        const resultUrl = mediaUrl(task);
        const resultLink = isDone && (resultUrl || task.imageId)
            ? (resultUrl
                ? '<a class="tq-item__result-link" href="' + esc(resultUrl) +
                  '" target="_blank" rel="noopener noreferrer">· ' +
                  (task.type === 'audio' ? '播放音频' : '打开链接') + '</a>'
                : '<button class="tq-item__result-link" data-tq-action="view" data-tq-id="' +
                  esc(task.id) + '">· 打开预览</button>')
            : '';

        const detailsRow = (detailParts.length || resultLink)
            ? '<div class="tq-item__details">' +
              detailParts.map((part) => {
                  if (part.kind === 'time') {
                      return '<span class="tq-item__time">' + esc(part.text) + '</span>';
                  }
                  // The duration counts up while the task runs, so it is
                  // refreshed every second.
                  if (part.kind === 'duration') {
                      return '<span class="tq-item__size tq-item__duration" ' +
                          'data-tq-duration="' + esc(task.id) + '">' + MIDDOT + ' ' + esc(part.text) + '</span>';
                  }
                  return '<span class="tq-item__size">' + MIDDOT + ' ' + esc(part.text) + '</span>';
              }).join('') +
              resultLink +
              '</div>'
            : '';

        // 「疑似卡住」—— 阶段二.3。
        //
        // The 15-minute budget is one answer for two situations: 「慢但
        // 成功」and 「彻底卡死」. The user had to wait out the whole
        // budget to find out which one it was. Now the row says so as
        // soon as the task has used most of it — and offers the early
        // retry, so the waiting can end before the watchdog does.
        //
        // The flag comes from the server (``task.stalled``): it knows
        // the type's budget, the frontend only knows the row.
        const isStalled = isActive && taskIsStalled(task);
        const stalledTag = isStalled
            ? '<span class="tq-tag tq-tag--stalled" title="已用掉大部分时间预算仍未完成，' +
              '可以提前重试">疑似卡住</span>'
            : '';
        const stalledBlock = isStalled
            ? '<div class="tq-item__stalled">疑似卡住：已等待 ' +
              esc(formatDurationShort(task.elapsedSeconds)) +
              '，最多再等 ' + esc(formatDurationShort(task.remainingSeconds)) +
              '。不想再等可以提前重试。</div>'
            : '';

        // Seedream 原生分层：展示全部图层缩略图（背景 + 前景），点击看大图。
        let layerStrip = '';
        const layers = (result && Array.isArray(result.layers)) ? result.layers : [];
        if (isDone && layers.length > 1) {
            const thumbs = layers.map((layer, idx) => {
                const label = layer.zIndex === 0 ? '背景' : ('图层 ' + layer.zIndex);
                const img = layer.imageId
                    ? '/api/thumb/' + layer.imageId + '?w=160'
                    : (layer.url || '');
                if (!img) return '';
                return '<button type="button" class="tq-item__layer-thumb" data-tq-layer="' + idx +
                    '" data-tq-id="' + esc(task.id) + '" title="' + esc(label) + '">' +
                    '<img src="' + esc(img) + '" alt="" loading="lazy" decoding="async">' +
                    '<span class="tq-item__layer-badge">' + esc(label) + '</span></button>';
            }).join('');
            const failedNote = result.layerFailedCount
                ? '<span class="tq-item__layer-failed"> · ' + result.layerFailedCount + ' 层下载失败</span>'
                : '';
            layerStrip = '<div class="tq-item__layers"><span class="tq-item__layers-title">' +
                layers.length + ' 层' + failedNote + '</span>' + thumbs + '</div>';
        } else if (isDone && result && result.layerFailedCount) {
            layerStrip = '<div class="tq-item__layers"><span class="tq-item__layer-failed">' +
                result.layerFailedCount + ' 层下载失败</span></div>';
        } else if (isDone && result && result.layerNotice) {
            layerStrip = '<div class="tq-item__layers"><span class="tq-item__layer-failed">' +
                esc(result.layerNotice) + '</span></div>';
        }

        return '<div class="tq-item' + (isActive ? ' tq-item--active' : '') +
            (isFailed ? ' tq-item--failed' : '') +
            (isStalled ? ' tq-item--stalled' : '') +
            (selected ? ' tq-item--selected' : '') + '" data-tq-task="' + esc(task.id) + '">' +
            checkbox +
            preview +
            '<div class="tq-item__body">' +
            '<div class="tq-item__prompt">' + esc(task.prompt || '(无提示词)') + '</div>' +
            '<div class="tq-item__tags">' +
            '<span class="tq-tag tq-tag--status tq-tag--' + esc(status) + '">' +
            esc(TASK_ITEM_STATUS_LABELS[status] || status) + '</span>' +
            (task.model ? '<span class="tq-tag">' + esc(task.model) + '</span>' : '') +
            (task.providerName ? '<span class="tq-tag">' + esc(task.providerName) + '</span>' : '') +
            sourceTag +
            deletedResultTag +
            resolutionTag +
            durationTag +
            audioDurationTag +
            slotTag +
            stalledTag +
            (isActive && task.phase ? '<span class="tq-tag">' +
                esc(PHASE_LABELS[task.phase] || task.phase) + '</span>' : '') +
            '</div>' +
            layerStrip +
            detailsRow +
            progressBar +
            stalledBlock +
            errorBlock +
            '</div>' +
            actions +
            '</div>';
    }

    /**
     * Open the full preview of a finished task.
     *
     * OpenTu opens its own media preview
     * (TaskQueuePanel.tsx:996-1007 — ``handlePreviewOpen``). Magpie has
     * the gallery lightbox instead, so an image that landed in the
     * library is opened there; a result that only lives at an upstream
     * URL is opened in a new tab.
     */
    function openTaskPreview(taskId) {
        const task = findTask(taskId);
        if (!task) return;

        if (!task.imageId && task.resultDeleted) {
            toast('结果图已删除，可重试重新生成');
            return;
        }
        const params = task.params || {};
        const context = params.generationContext;
        const previewRoot = context && typeof context === 'object'
            ? Number(context.previewSourceImageId || params.sourceImageId || 0)
            : (params.previewEdit ? Number(params.sourceImageId || 0) : 0);
        if (!task.imageId && previewRoot && typeof window.openLightbox === 'function') {
            window.openLightbox(previewRoot);
            return;
        }

        if (task.imageId && typeof window.openLightbox === 'function') {
            window.openLightbox(task.imageId);
            return;
        }

        const url = mediaUrl(task);
        if (url) {
            window.open(url, '_blank', 'noopener noreferrer');
            return;
        }

        toast('该任务没有可预览的结果');
    }

    /**
     * Show or hide the raw provider answer of a failure.
     *
     * The block is toggled in place — the row is not re-rendered, because
     * the list measures the height of every row and a re-render would
     * throw the measurement away.
     */
    function toggleErrorDetails(button) {
        const block = button.parentNode &&
            button.parentNode.querySelector('.tq-item__error-details');
        if (!block) return;
        const open = block.hasAttribute('hidden');
        if (open) block.removeAttribute('hidden');
        else block.setAttribute('hidden', 'hidden');
        button.setAttribute('aria-expanded', open ? 'true' : 'false');
        button.textContent = open ? '收起' : '详情';
    }

    /**
     * One small icon button (OpenTu ``<Button variant="text" icon={…} />``).
     */
    function iconButton(iconName, tip, taskId, action, extraClass) {
        return '<button class="tq-item__icon-btn' + (extraClass ? ' ' + extraClass : '') +
            '" data-tq-action="' + action + '" data-tq-id="' + esc(taskId) + '" ' +
            'aria-label="' + esc(tip) + '" title="' + esc(tip) + '">' + icon(iconName) + '</button>';
    }

    function bindTaskActions(host) {
        host.querySelectorAll('[data-tq-action]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const taskId = btn.dataset.tqId;
                const action = btn.dataset.tqAction;
                if (action === 'retry') retryTask(taskId).catch((err) => toast(err.message, 'error'));
                else if (action === 'retry-stalled') {
                    askConfirm('提前重试这个疑似卡住的任务？', {
                        body: '当前这次生成会被放弃并重新排队，'
                            + '如果上游其实还在渲染，那张图可能仍会产生费用。',
                        okText: '提前重试',
                        cancelText: '继续等待',
                    }).then((ok) => {
                        if (!ok) return;
                        retryStalledTask(taskId).catch((err) => toast(err.message, 'error'));
                    });
                }
                else if (action === 'cancel') cancelTask(taskId).catch((err) => toast(err.message, 'error'));
                else if (action === 'delete') {
                    askConfirm('确定删除该任务记录？', {
                        body: '任务记录会被移除，这一步无法撤销。',
                        okText: '删除',
                        cancelText: '取消',
                        danger: true,
                    }).then((ok) => {
                        if (!ok) return;
                        deleteTask(taskId).catch((err) => toast(err.message, 'error'));
                    });
                } else if (action === 'download') {
                    downloadTask(taskId);
                } else if (action === 'copy') {
                    copyTaskText(taskId);
                } else if (action === 'regenerate') {
                    prefillTask(taskId, 'prefill');
                } else if (action === 'edit') {
                    prefillTask(taskId, 'edit');
                } else if (action === 'insert') {
                    insertTaskResult(taskId);
                } else if (action === 'view') {
                    openTaskPreview(taskId);
                } else if (action === 'toggle-error-details') {
                    toggleErrorDetails(btn);
                }
            });
        });

        host.querySelectorAll('.tq-item__layer-thumb').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const task = findTask(btn.dataset.tqId);
                if (!task || !task.result || !Array.isArray(task.result.layers)) return;
                const layer = task.result.layers[Number(btn.dataset.tqLayer)];
                if (!layer) return;
                if (layer.imageId && typeof window.openLightbox === 'function') {
                    window.openLightbox(layer.imageId);
                } else if (layer.url) {
                    window.open(layer.url, '_blank', 'noopener noreferrer');
                }
            });
        });

        // The preview is also reachable with the keyboard — OpenTu keeps
        // the preview a real control (TaskItem.tsx:607-612).
        host.querySelectorAll('.tq-item__preview--clickable').forEach((box) => {
            box.addEventListener('keydown', (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                event.stopPropagation();
                openTaskPreview(box.dataset.tqId);
            });
        });

        host.querySelectorAll('[data-tq-select]').forEach((box) => {
            box.addEventListener('change', () => {
                const id = box.dataset.tqSelect;
                if (box.checked) QueueState.selectedTaskIds.add(id);
                else QueueState.selectedTaskIds.delete(id);
                renderBatchActions();
            });
        });
    }

    /**
     * The "插入" button — put a finished task's result back where it
     * belongs.
     *
     * OpenTu inserts the result into its canvas. Magpie has a gallery
     * instead: an image is already in the library, so the button opens it
     * there; a text result is copied into the composer.
     */
    function insertTaskResult(taskId) {
        const task = findTask(taskId);
        if (!task) return;
        if (!task.imageId && task.resultDeleted) {
            toast('结果图已删除，可重试重新生成');
            return;
        }
        const taskLayers = task.result && Array.isArray(task.result.layers) ? task.result.layers : [];
        if (taskLayers.length > 1) {
            toast('已拆出 ' + taskLayers.length + ' 层，点图层缩略图逐张查看');
        }
        if (task.imageId) {
            if (typeof window.openLightbox === 'function') {
                window.openLightbox(task.imageId);
                toast('已在图库中打开');
            } else {
                toast('图库尚未就绪', 'error');
            }
            return;
        }
        const result = task.result || {};
        const text = result.text || result.chatResponse || result.lyrics || '';
        if (text) {
            const bar = window.MagpieInputBar;
            if (bar && typeof bar.insertText === 'function') {
                bar.insertText(text);
                toast('已插入到输入框');
            } else {
                toast('输入栏尚未就绪', 'error');
            }
            return;
        }
        const url = mediaUrl(task);
        if (url) {
            window.open(url, '_blank', 'noopener');
            toast('已打开结果');
        } else {
            toast('没有可插入的结果', 'error');
        }
    }

    /**
     * Called when the queue tab becomes visible.
     *
     * The event stream keeps the list current, so a full reload is only
     * needed when the stream is down — or when the archive view is opened,
     * because the archive lives behind a separate query.
     */
    function onTabVisible() {
        if (QueueState.tab === 'archived') {
            loadTasks();
            return;
        }
        if (QueueState.streamState === 'open') {
            render();
            return;
        }
        loadTasks();
    }

    /**
     * Point at one row of the queue.
     *
     * The task notifier calls this when the user clicks a bubble next to
     * the assistant's icon: the queue is opened on the tab that holds the
     * task and the row is scrolled into view and highlighted.
     *
     * A task that is not in the current view (a failed task while the
     * queue sits on the 「全部」 tab is fine, but a *archived* task is
     * not) cannot be pointed at — the caller gets ``false`` back.
     */
    function focusTask(taskId) {
        if (!taskId) return false;
        const task = findTask(taskId);
        if (!task) return false;

        // Switch to the tab that holds the task. A task that was archived
        // lives behind the archive query, so it needs a reload first.
        const wanted = task.archived ? 'archived'
            : task.status === 'failed' ? 'failed'
            : task.status === 'completed' ? 'completed'
            : 'active';
        if (QueueState.tab !== wanted) {
            QueueState.tab = wanted;
            QueueState.includeArchived = wanted === 'archived';
            saveQueueState();
            if (wanted === 'archived') {
                loadTasks().then(() => highlightTask(taskId));
                return true;
            }
            render();
        }
        highlightTask(taskId);
        return true;
    }

    /**
     * Scroll a row into view and flash it.
     *
     * The row may not be painted yet — the list is virtualised once it
     * grows past twenty rows, so the row is only in the DOM when it is
     * inside the viewport. In that case the list is scrolled to the row's
     * position first and the flash happens a moment later.
     */
    function highlightTask(taskId) {
        const host = el('tqList');
        if (!host) return;

        const flash = (node) => {
            if (!node) return;
            node.scrollIntoView({ behavior: 'smooth', block: 'center' });
            node.classList.add('tq-item--flash');
            window.setTimeout(() => node.classList.remove('tq-item--flash'), 2400);
        };

        const existing = host.querySelector('[data-tq-task="' + taskId + '"]');
        if (existing) {
            flash(existing);
            return;
        }

        // The row is not painted — it is outside the virtual window. Scroll
        // the list to the row's index and flash it once it is there.
        const tasks = visibleTasks();
        const index = tasks.findIndex((t) => t.id === taskId);
        if (index < 0) return;
        const list = host.querySelector('[data-tq-vlist]') || host;
        // The row sits at the sum of the heights of the rows before it,
        // plus the gaps between them (see ``rowOffset``).
        const rowTop = rowOffset(tasks, index);
        // Writing the offset back fires a ``scroll`` event, which would
        // rebuild the window and move the row again. The flag tells the
        // scroll handler that this write is deliberate.
        QueueState.restoringScroll = true;
        list.scrollTop = Math.max(0, rowTop - list.clientHeight / 2);
        QueueState.scrollTop = list.scrollTop;
        QueueState.restoringScroll = false;
        window.setTimeout(() => {
            const node = host.querySelector('[data-tq-task="' + taskId + '"]');
            if (node) flash(node);
        }, 120);
    }

    // ── Badge ─────────────────────────────────────────────────────────

    /**
     * The badge on the 「队列」 tab — how many tasks are running.
     *
     * The number comes from the server's counters (``counts.active``),
     * not from a tally of the rows the browser happens to have loaded.
     * A local tally would only see the page of rows that was fetched, so
     * the badge would under-report the queue (and report nothing at all
     * when the queue is on the 「历史」 tab, whose rows are archived).
     */
    function updateBadge() {
        const badge = el('wsQueueBadge');
        if (!badge) return;
        const count = countFor('active');
        badge.textContent = count > 99 ? '99+' : String(count);
        badge.style.display = count > 0 ? '' : 'none';
    }

    // ── Polling ───────────────────────────────────────────────────────

    function startPolling() {
        if (QueueState.pollTimer) return;
        QueueState.pollTimer = setInterval(() => {
            // The SSE stream is the primary channel; the poll is the fallback
            // that keeps the list correct while the stream is down.
            if (QueueState.streamState === 'open') return;
            loadTasks();
        }, STATUS_POLL_INTERVAL);
    }

    function stopPolling() {
        if (QueueState.pollTimer) {
            clearInterval(QueueState.pollTimer);
            QueueState.pollTimer = null;
        }
    }

    // ── The progress ticker ───────────────────────────────────────────

    /**
     * Whether the task is 「疑似卡住」right now.
     *
     * The server decides this when the row is read (``task.stalled``),
     * but a row can stay on screen for minutes while the SSE stream is
     * quiet — and the flag has to appear the moment the threshold is
     * crossed, not at the next poll.
     *
     * The row carries the budget and the threshold, so the browser can
     * do the arithmetic itself. The server's answer wins when the two
     * disagree (the server knows about the type's own budget).
     */
    function taskIsStalled(task) {
        if (!task) return false;
        if (ACTIVE_STATUSES.indexOf(task.status) < 0) return false;
        if (task.stalled === true) return true;
        const threshold = Number(task.stalledAfterSeconds);
        if (!threshold || !isFinite(threshold)) return false;
        const started = parseTimestamp(task.startedAt || task.createdAt);
        if (!started) return false;
        return (Date.now() - started) / 1000 >= threshold;
    }

    /**
     * Keep the progress of the running tasks moving.
     *
     * The simulated progress of an image task is derived from the elapsed
     * time, so the overlay has to be repainted once a second while any
     * image task is running (OpenTu ``useImageTaskProgress`` ticks every
     * 1000ms — hooks/useImageTaskProgress.ts:7).
     *
     * Only the volatile parts of the overlay are touched — the ring, the
     * percentage, the phase copy and the bar — so the list is not rebuilt
     * under the user's cursor.
     */
    function tickProgress() {
        const host = el('tqList');
        if (!host) return;

        // 阶段二.3 —— the 「疑似卡住」flag is a property of the *moment*:
        // a row that crosses the threshold has to say so right away, not
        // at the next poll (the poll is the fallback for a dead SSE
        // stream, so it can be seconds away).
        //
        // The flip is rare — once per task — so the whole list is
        // repainted only when something actually changed.
        const stalledNow = QueueState.tasks.some(taskIsStalled);
        if (stalledNow !== QueueState.stalledShown) {
            QueueState.stalledShown = stalledNow;
            render();
            return;
        }

        // The execution duration of a running task counts up, so it is
        // refreshed every second (OpenTu TaskItem.tsx:835-842 reads
        // ``Date.now()`` on every render).
        //
        // 找任务是 O(1) 的 —— 旧代码是 ``tasks.find(t => t.id === ...)``，
        // 一屏 30 行 × 队列 200 个任务 = 每秒 6000 次比较。这个刷新
        // 每秒跑一次，是队列面板最热的路径。
        host.querySelectorAll('[data-tq-duration]').forEach((node) => {
            const task = findTask(node.getAttribute('data-tq-duration'));
            if (!task) return;
            const label = taskDuration(task);
            if (label) node.textContent = MIDDOT + ' ' + label;
        });

        const overlays = host.querySelectorAll('[data-tq-progress-id]');
        if (!overlays.length) return;

        overlays.forEach((overlay) => {
            const task = findTask(overlay.getAttribute('data-tq-progress-id'));
            if (!task) return;

            const progress = Progress.resolveTaskDisplayProgress(task);
            const statusText = Progress.resolveStatusText(task, progress);

            // The ring tracks the progress.
            const fill = overlay.querySelector('.tqd__ring-progress');
            if (fill && progress !== null) {
                const circumference = 2 * Math.PI * 42;
                fill.style.strokeDasharray = circumference;
                fill.style.strokeDashoffset = circumference * (1 - progress / 100);
            }
            const percent = overlay.querySelector('.tqd__percentage');
            if (percent && progress !== null) {
                percent.textContent = Progress.clampProgress(progress) + '%';
            }

            const statusNode = overlay.querySelector('.tqd__status');
            if (statusNode && statusNode.textContent !== statusText) {
                statusNode.textContent = statusText;
            }

            const barFill = overlay.querySelector('.tpo__bar-fill');
            if (barFill && progress !== null) {
                barFill.style.width = Progress.clampProgress(progress) + '%';
            }
        });
    }

    function syncProgressTicker() {
        // The ticker runs while any task is running — the duration of a
        // running task counts up, and the progress of an image task is
        // simulated.
        const needs = QueueState.tasks.some((t) =>
            ACTIVE_STATUSES.indexOf(t.status) >= 0);
        if (needs && !QueueState.progressTimer) {
            QueueState.progressTimer = setInterval(tickProgress, 1000);
        } else if (!needs && QueueState.progressTimer) {
            clearInterval(QueueState.progressTimer);
            QueueState.progressTimer = null;
        }
    }

    // ── Bootstrapping ─────────────────────────────────────────────────

    function init() {
        // The panel state is restored before the first fetch, so the
        // archived tab loads the archived tasks right away.
        restoreQueueState();
        loadTasks();
        startStream();
        startPolling();

        // Refresh the gallery when a task lands in the library: once per
        // newly completed task id, not only when the completed count grows
        // (a swap inside one refresh batch would otherwise be missed).
        const seenCompleted = new Set();
        onTasksChanged(() => {
            const newlyCompleted = QueueState.tasks.filter(
                (t) => t.status === 'completed' && !t.archived && t.id && !seenCompleted.has(t.id));
            newlyCompleted.forEach((t) => seenCompleted.add(t.id));
            if (newlyCompleted.length) {
                // A generated picture becomes the cover of the master
                // library and of its project, so the workspace sidebar has
                // to be refetched as well — ``gallery.js`` owns
                // ``refreshGallery()`` for that.
                if (typeof window.refreshGallery === 'function') {
                    window.refreshGallery();
                } else {
                    if (typeof window.loadImages === 'function') window.loadImages();
                    if (typeof window.loadStats === 'function') window.loadStats();
                }
            }
            // The simulated progress moves on its own, so the ticker
            // runs whenever an image task is running.
            syncProgressTicker();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.MagpieTaskQueue = {
        state: QueueState,
        load: loadTasks,
        refresh: loadTasks,
        render: render,
        startPolling: startPolling,
        stopPolling: stopPolling,
        startStream: startStream,
        stopStream: stopStream,
        createTask: createTask,
        retryTask: retryTask,
        // 阶段二.3 —— 提前重试一个「疑似卡住」的任务。
        retryStalledTask: retryStalledTask,
        taskIsStalled: taskIsStalled,
        renderTaskItem: renderTaskItem,
        cancelTask: cancelTask,
        deleteTask: deleteTask,
        batchRetry: batchRetry,
        batchCancel: batchCancel,
        batchDelete: batchDelete,
        clearByStatus: clearByStatus,
        onTasksChanged: onTasksChanged,
        onTabVisible: onTabVisible,
        // Exposed so the index-freshness regression test can drive one
        // event through the real code path.
        applyTaskEvent: applyTaskEvent,
        // The O(1) lookup — and the place where a stale index gets
        // rebuilt.
        findTask: findTask,
        focusTask: focusTask,
        visibleTasks: visibleTasks,
        render: render,
        // The card actions (OpenTu TaskItem.tsx).
        downloadTask: downloadTask,
        prefillTask: prefillTask,
        insertTaskResult: insertTaskResult,
        buildDownloadItems: buildDownloadItems,
        sanitizeFilename: sanitizeFilename,
    };
})();
