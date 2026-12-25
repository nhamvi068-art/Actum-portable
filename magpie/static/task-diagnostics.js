/* ═══════════════════════════════════════════════════════════════════
   Magpie — 任务诊断面板 (Task diagnostics panel)

   「队列」回答的是「现在有什么任务」；这个面板回答的是另一个问题：
   「为什么慢、为什么失败」。

   服务器那边已经有一个聚合端点 ``GET /api/tasks/diagnostics``（见
   ``magpie/gallery.py``），它把最近一段时间的任务算成四张表：

     * 每个模型的 p50 / p95 耗时，以及上传 / 上游 / 下载三段耗时 ——
       于是「上游慢」和「图片没下载下来」不再长得一样；
     * 每个错误码的次数 —— 于是网络故障不会被算成供应商故障；
     * 每个错误码的**一句话结论**和**可重试性** ——
       于是「重试这 12 个超时会白花钱」这件事能被看见；
     * 每个错误码对应的任务 id —— 于是「把这 12 个重试一遍」只差一个
       按钮。

   这些数据在服务器上算了很久了，却从来没有人看过它：这个面板就是
   那个「看」。

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    // ── Constants ──────────────────────────────────────────────────────────

    // The window the aggregation covers. The server counts the last
    // ``days`` days, so the picker is in days.
    const DAY_RANGES = [
        { days: 1, label: '24 小时' },
        { days: 7, label: '7 天' },
        { days: 30, label: '30 天' },
    ];

    // The phase labels — the same words the queue row uses, so a phase
    // in the diagnostics table means the same thing as a phase in the
    // queue.
    const PHASE_LABELS = {
        submitting: '提交中',
        polling: '等待结果',
        downloading: '下载中',
    };

    const STATUS_LABELS = {
        pending: '排队中',
        processing: '生成中',
        completed: '已完成',
        failed: '失败',
        cancelled: '已取消',
    };

    // ── State ─────────────────────────────────────────────────────────────

    const DiagState = {
        days: 7,
        data: null,
        loading: false,
        error: '',
        // The id of the group whose detail list is open. Only one at a
        // time — the panel is a narrow sidebar, and two open lists
        // would push the tables off the screen.
        expandedCode: '',
    };

    // ── Helpers ───────────────────────────────────────────────────────────

    function el(id) {
        return document.getElementById(id);
    }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function apiFetch(url, options) {
        return fetch(url, Object.assign({
            headers: { 'Content-Type': 'application/json' },
        }, options || {})).then(function (res) {
            if (!res.ok) {
                return res.json().catch(function () { return {}; }).then(function (data) {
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
     * The native ``window.confirm`` is unusable in this app — it runs in
     * a webview whose modal dialogs are disabled, so the call may never
     * return and the button looks dead. ``app-dialog.js`` wraps the real
     * DOM dialog.
     */
    function askConfirm(message, options) {
        const dialog = window.MagpieDialog;
        if (!dialog || typeof dialog.confirm !== 'function') {
            return Promise.resolve(true);
        }
        return dialog.confirm(message, options);
    }

    /**
     * A duration in milliseconds as a short, readable string.
     *
     * The unit switches with the magnitude: a slow task is measured in
     * seconds or minutes, a fast one in milliseconds. A single unit for
     * everything would make the fast column unreadable.
     */
    function formatDuration(ms) {
        if (ms == null || !isFinite(ms)) return '—';
        const value = Number(ms);
        if (value < 1000) return Math.round(value) + ' ms';
        if (value < 60000) return (value / 1000).toFixed(1) + ' s';
        const minutes = Math.floor(value / 60000);
        const seconds = Math.round((value % 60000) / 1000);
        return minutes + ' 分 ' + seconds + ' 秒';
    }

    function formatBytes(value) {
        if (value == null || !isFinite(value)) return '—';
        const bytes = Number(value);
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / 1024 / 1024).toFixed(2) + ' MB';
    }

    /**
     * The widest bar of a small horizontal bar chart.
     *
     * The bars are scaled against the largest value of the *same* table,
     * so the comparison is always between comparable things.
     */
    function barWidth(value, max) {
        if (!value || !max) return 0;
        return Math.max(3, Math.round((value / max) * 100));
    }

    // ── Data ───────────────────────────────────────────────────────────────

    function load() {
        DiagState.loading = true;
        DiagState.error = '';
        render();

        return apiFetch('/api/tasks/diagnostics?days=' + DiagState.days + '&limit=5000')
            .then(function (data) {
                DiagState.data = data || null;
                DiagState.loading = false;
                render();
                return DiagState.data;
            })
            .catch(function (err) {
                DiagState.error = err.message || '诊断数据加载失败';
                DiagState.loading = false;
                render();
                return null;
            });
    }

    // ── Rendering ─────────────────────────────────────────────────────────

    function render() {
        const host = el('tdPanel');
        if (!host) return;

        host.innerHTML =
            '<div class="td-toolbar">' +
            '<div class="td-toolbar__title">任务诊断</div>' +
            '<div class="td-ranges" id="tdRanges">' +
            DAY_RANGES.map(function (range) {
                return '<button class="td-range' +
                    (DiagState.days === range.days ? ' td-range--active' : '') +
                    '" data-td-days="' + range.days + '">' + esc(range.label) + '</button>';
            }).join('') +
            '</div>' +
            '</div>' +
            renderBody();

        bindToolbar();
    }

    function renderBody() {
        if (DiagState.loading && !DiagState.data) {
            return '<div class="td-empty">正在加载诊断数据…</div>';
        }
        if (DiagState.error) {
            return '<div class="td-empty td-empty--error">' + esc(DiagState.error) + '</div>';
        }
        if (!DiagState.data) {
            return '<div class="td-empty">尚未加载诊断数据</div>';
        }

        const data = DiagState.data;
        if (!data.total) {
            return '<div class="td-empty">这段时间里没有任务记录</div>';
        }

        return renderSummary(data) +
            renderErrorGroups(data) +
            renderModels(data) +
            renderPhases(data) +
            renderCompression(data) +
            renderSamples(data);
    }

    /**
     * The four numbers at the top — how much happened, how much failed,
     * and how long it took.
     */
    function renderSummary(data) {
        let failed = 0;
        const models = data.models || {};
        Object.keys(models).forEach(function (model) {
            failed += (models[model] && models[model].failed) || 0;
        });

        const total = data.total || 0;
        const rate = total ? Math.round((failed / total) * 100) : 0;

        return '<div class="td-summary">' +
            '<div class="td-stat"><div class="td-stat__value">' + total + '</div>' +
            '<div class="td-stat__label">任务总数</div></div>' +
            '<div class="td-stat td-stat--danger"><div class="td-stat__value">' + failed + '</div>' +
            '<div class="td-stat__label">失败（' + rate + '%）</div></div>' +
            '<div class="td-stat"><div class="td-stat__value">' +
            Object.keys(models).length + '</div>' +
            '<div class="td-stat__label">模型数</div></div>' +
            '</div>';
    }

    /**
     * The error groups — one card per error code.
     *
     * The card carries the count, the sentence that says what to do, and
     * — when a retry can actually help — a button that retries the whole
     * group.
     */
    function renderErrorGroups(data) {
        const groups = data.errorGroups || [];
        if (!groups.length) {
            return '<div class="td-section"><div class="td-section__title">失败分类</div>' +
                '<div class="td-empty td-empty--inline">这段时间里没有失败的任务</div></div>';
        }

        const html = groups.map(function (group) {
            const expanded = DiagState.expandedCode === group.code;
            const ids = group.taskIds || [];
            const retryable = group.retryable && ids.length;

            let html = '<div class="td-group' + (expanded ? ' td-group--open' : '') + '">' +
                '<div class="td-group__head">' +
                '<button class="td-group__code" data-td-expand="' + esc(group.code) + '">' +
                esc(group.code) +
                '<span class="td-group__count">' + group.count + '</span>' +
                '</button>' +
                (retryable
                    ? '<button class="td-group__retry" data-td-retry="' + esc(group.code) + '">重试这 ' +
                      ids.length + ' 个</button>'
                    : '<span class="td-group__no-retry" title="重试不会成功，请按上面的结论改参数或换渠道">不可重试</span>') +
                '</div>' +
                '<div class="td-group__reason">' + esc(group.reason || '') + '</div>';

            if (expanded) {
                html += '<div class="td-group__tasks">' +
                    (ids.length
                        ? ids.map(function (id) {
                            return '<button class="td-task-id" data-td-focus="' + esc(id) + '">' +
                                esc(id) + '</button>';
                        }).join('')
                        : '<div class="td-empty td-empty--inline">这个错误码下没有可显示的任务</div>') +
                    '</div>';
            }

            return html + '</div>';
        }).join('');

        return '<div class="td-section"><div class="td-section__title">失败分类</div>' +
            '<div class="td-groups">' + html + '</div></div>';
    }

    /**
     * The per-model table — where the time goes.
     */
    function renderModels(data) {
        const models = data.models || {};
        const names = Object.keys(models).sort(function (a, b) {
            return (models[b].count || 0) - (models[a].count || 0);
        });
        if (!names.length) return '';

        const maxCount = names.reduce(function (max, name) {
            return Math.max(max, models[name].count || 0);
        }, 0);

        const rows = names.map(function (name) {
            const entry = models[name] || {};
            const failed = entry.failed || 0;
            const rate = entry.count ? Math.round((failed / entry.count) * 100) : 0;

            return '<tr>' +
                '<td class="td-model">' +
                '<div class="td-model__name" title="' + esc(name) + '">' + esc(name) + '</div>' +
                '<div class="td-bar"><span class="td-bar__fill" style="width:' +
                barWidth(entry.count, maxCount) + '%"></span></div>' +
                '</td>' +
                '<td class="td-num">' + (entry.count || 0) + '</td>' +
                '<td class="td-num' + (failed ? ' td-num--danger' : '') + '">' + failed +
                (entry.count ? ' (' + rate + '%)' : '') + '</td>' +
                '<td class="td-num">' + formatDuration(entry.p50Ms) + '</td>' +
                '<td class="td-num">' + formatDuration(entry.p95Ms) + '</td>' +
                '<td class="td-num td-num--muted">' + formatDuration(entry.uploadP50Ms) + '</td>' +
                '<td class="td-num td-num--muted">' + formatDuration(entry.upstreamP50Ms) + '</td>' +
                '<td class="td-num td-num--muted">' + formatDuration(entry.downloadP50Ms) + '</td>' +
                '</tr>';
        }).join('');

        return '<div class="td-section"><div class="td-section__title">各模型耗时</div>' +
            '<table class="td-table">' +
            '<thead><tr>' +
            '<th>模型</th><th>数量</th><th>失败</th><th>p50</th><th>p95</th>' +
            '<th>上传</th><th>上游</th><th>下载</th>' +
            '</tr></thead><tbody>' + rows + '</tbody></table>' +
            '<div class="td-hint">「上传 / 上游 / 下载」是 p50 —— 三段分开看，才知道时间花在哪。</div>' +
            '</div>';
    }

    /**
     * The phase distribution — where the tasks were when they ran.
     */
    function renderPhases(data) {
        const phases = data.phases || {};
        const names = Object.keys(phases);
        if (!names.length) return '';

        const max = names.reduce(function (acc, name) {
            return Math.max(acc, phases[name] || 0);
        }, 0);

        const rows = names.map(function (name) {
            return '<div class="td-phase">' +
                '<div class="td-phase__label">' + esc(PHASE_LABELS[name] || name) + '</div>' +
                '<div class="td-bar td-bar--wide"><span class="td-bar__fill" style="width:' +
                barWidth(phases[name], max) + '%"></span></div>' +
                '<div class="td-phase__count">' + phases[name] + '</div>' +
                '</div>';
        }).join('');

        return '<div class="td-section"><div class="td-section__title">任务所处阶段</div>' +
            '<div class="td-phases">' + rows + '</div></div>';
    }

    /**
     * The compression summary — how much the reference images were
     * shrunk before they were sent.
     */
    function renderCompression(data) {
        const compression = data.compression || {};
        if (!compression.count) return '';

        const saved = compression.savedBytes || 0;
        const before = compression.avgBeforeBytes || 0;
        const after = compression.avgAfterBytes || 0;
        const percent = before ? Math.round((saved / before) * 100) : 0;

        return '<div class="td-section"><div class="td-section__title">参考图压缩</div>' +
            '<div class="td-summary">' +
            '<div class="td-stat"><div class="td-stat__value">' + compression.count + '</div>' +
            '<div class="td-stat__label">压缩次数</div></div>' +
            '<div class="td-stat"><div class="td-stat__value">' + percent + '%</div>' +
            '<div class="td-stat__label">平均省下</div></div>' +
            '<div class="td-stat"><div class="td-stat__value">' +
            formatBytes(before) + '</div>' +
            '<div class="td-stat__label">压缩前</div></div>' +
            '</div>' +
            '<div class="td-hint">压缩后平均 ' + formatBytes(after) + '。</div>' +
            '</div>';
    }

    /**
     * The most recent tasks — the rows behind the numbers.
     */
    function renderSamples(data) {
        const samples = data.samples || [];
        if (!samples.length) return '';

        const rows = samples.slice(0, 20).map(function (sample) {
            const status = sample.status || '';
            return '<tr>' +
                '<td class="td-model"><div class="td-model__name" title="' +
                esc(sample.model || '') + '">' + esc(sample.model || '—') + '</div></td>' +
                '<td><span class="td-status td-status--' + esc(status) + '">' +
                esc(STATUS_LABELS[status] || status) + '</span></td>' +
                '<td class="td-num td-num--muted">' + esc(PHASE_LABELS[sample.phase] || sample.phase || '—') + '</td>' +
                '<td class="td-num">' + formatDuration(sample.durationMs) + '</td>' +
                '<td class="td-num td-num--muted">' + esc(sample.errorCode || '—') + '</td>' +
                '</tr>';
        }).join('');

        return '<div class="td-section"><div class="td-section__title">最近的任务</div>' +
            '<table class="td-table">' +
            '<thead><tr><th>模型</th><th>状态</th><th>阶段</th><th>耗时</th><th>错误码</th></tr></thead>' +
            '<tbody>' + rows + '</tbody></table></div>';
    }

    // ── Actions ───────────────────────────────────────────────────────────

    /**
     * Retry every task of one error group.
     *
     * The group is only offered when the failure is retryable — a
     * filtered request or an unsupported parameter fails the same way
     * when it is sent again, and retrying it only burns money.
     *
     * The retry goes through the queue's own ``retry_task``, so the
     * attempt keeps the **same request id**: the upstream is asked
     * whether the original submission produced a picture before a new
     * one is billed.
     */
    function retryGroup(code) {
        const groups = (DiagState.data && DiagState.data.errorGroups) || [];
        const group = groups.find(function (item) { return item.code === code; });
        if (!group) return;

        const ids = group.taskIds || [];
        if (!ids.length) {
            toast('这个错误码下没有可重试的任务');
            return;
        }
        if (!group.retryable) {
            toast('这类失败重试不会成功，请按结论调整参数', 'error');
            return;
        }

        askConfirm('重试这 ' + ids.length + ' 个「' + code + '」任务？',
            {
                body: '重试会沿用原来的请求号，优先回收上游已经生成好的结果，避免重复计费。',
                okText: '重试',
                cancelText: '取消',
            }
        ).then(function (ok) {
            if (!ok) return;
            return apiFetch('/api/tasks/retry', {
                method: 'POST',
                body: JSON.stringify({ taskIds: ids }),
            }).then(function (res) {
                toast('已重新排队 ' + ((res && res.count) || 0) + ' 个任务');
                if (window.MagpieTaskQueue && typeof window.MagpieTaskQueue.refresh === 'function') {
                    window.MagpieTaskQueue.refresh();
                }
                return load();
            });
        }).catch(function (err) {
            toast(err.message || '重试失败', 'error');
        });
    }

    /**
     * Point the queue at one task.
     *
     * The diagnostics panel is a different tab, so the task is not on
     * screen — the queue is told to switch to the tab that holds it and
     * scroll the row into view.
     */
    function focusTask(taskId) {
        const queue = window.MagpieTaskQueue;
        if (!queue || typeof queue.focusTask !== 'function') {
            toast('队列面板尚未就绪');
            return;
        }
        const ok = queue.focusTask(taskId);
        if (!ok) {
            toast('这个任务不在当前队列里', 'error');
            return;
        }
        if (typeof window.switchWorkspaceTab === 'function') {
            window.switchWorkspaceTab('queue');
        }
    }

    function bindToolbar() {
        const ranges = el('tdRanges');
        if (ranges) {
            ranges.querySelectorAll('[data-td-days]').forEach(function (btn) {
                btn.addEventListener('click', function () {
                    const days = Number(btn.dataset.tdDays);
                    if (!days || days === DiagState.days) return;
                    DiagState.days = days;
                    load();
                });
            });
        }

        const host = el('tdPanel');
        if (!host) return;

        host.querySelectorAll('[data-td-expand]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                const code = btn.dataset.tdExpand;
                DiagState.expandedCode = DiagState.expandedCode === code ? '' : code;
                render();
            });
        });

        host.querySelectorAll('[data-td-retry]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                retryGroup(btn.dataset.tdRetry);
            });
        });

        host.querySelectorAll('[data-td-focus]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                focusTask(btn.dataset.tdFocus);
            });
        });
    }

    // ── Bootstrapping ─────────────────────────────────────────────────────

    function init() {
        render();
        load();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.MagpieTaskDiagnostics = {
        state: DiagState,
        load: load,
        render: render,
        retryGroup: retryGroup,
    };
})();
