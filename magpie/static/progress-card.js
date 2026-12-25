/**
 * 生成中进度卡片 — the canvas placeholder card (OpenTu parity).
 *
 * OpenTu 1.1.29 puts a placeholder on its canvas the moment the user
 * presses send, and the placeholder carries the *aspect ratio of the
 * requested output* so the canvas reserves the right amount of room
 * before the pixels arrive:
 *
 *   AIInputBar.tsx:6122
 *     → ImageGenerationAnchorTransforms.insertAnchor(board, options)
 *   image-generation-anchor-submission.ts:46-70
 *     → resolveImageGenerationAnchorSize() → parseSizeToPixels(size)
 *       (size-ratio.ts:5-29 — a "16x9" token becomes 400 × 225)
 *   ImageGenerationAnchorContent.tsx
 *     → the ring, the phase label, the retry / details / dismiss actions
 *
 * Magpie has no Plait board, so the "canvas" is the masonry grid of the
 * gallery. This module renders the same placeholder card into that grid:
 * the card is prepended to the grid as soon as a task is submitted, its
 * box keeps the aspect ratio the user picked for the model (16:9 →
 * wide, 9:16 → tall, 1024x1536 → 2:3), and it is replaced by the real
 * image once the task completes.
 *
 * The ratio comes from the task row itself. ``task_queue.py``
 * ``_normalize_size_params()`` writes ``aspectRatio`` / ``width`` /
 * ``height`` into ``params``, so the frontend only has to read them.
 */

(function () {
    'use strict';

    // ── Constants (OpenTu parity) ────────────────────────────────────

    // The progress of a running task is calculated in one place —
    // ``task-progress.js`` — so the card in the gallery and the overlay
    // in the task queue always show the same number. It is a port of
    // OpenTu's ``useImageTaskProgress`` / ``image-task-progress.ts``.
    var Progress = window.MagpieTaskProgress;

    // The card is laid out in a masonry grid whose column width is
    // fluid (``masonry.js`` computes the column count from the width of
    // the canvas), so the box only carries the *ratio*; the height
    // follows from the rendered width.
    var DEFAULT_RATIO = 1;

    var ACTIVE_STATUSES = ['pending', 'processing'];

    // The copy icon of the failure block — OpenTu's anchor copies the
    // task id with a little round button.
    var COPY_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<rect x="9" y="9" width="12" height="12" rx="2.5"></rect>' +
        '<path d="M6 15H5a2 2 0 01-2-2V5a2 2 0 012-2h8a2 2 0 012 2v1"></path></svg>';

    // A failed card stays on the canvas like OpenTu's failed anchor (it
    // offers a retry), but it does not clog the grid forever — after this
    // many minutes it fades away on its own.
    var FAILED_CARD_TTL_MS = 5 * 60 * 1000;

    // The same for a card that says 「已完成」 but has no picture behind it.
    //
    // The card is supposed to be replaced by the picture the task
    // produced — that is what the ``imageId`` is for. A task that
    // completed without one leaves a green pill on the canvas that
    // nothing ever takes away, and it stays there for the whole session.
    //
    // The picture normally arrives with the task (the server imports it
    // before it announces the completion), so this TTL is only a safety
    // net: it makes sure a card can never clog the grid forever, no
    // matter how the task ended.
    var COMPLETED_CARD_TTL_MS = 5 * 60 * 1000;

    // ── Small helpers ────────────────────────────────────────────────

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function el(id) {
        return document.getElementById(id);
    }

    // The progress helpers live in ``task-progress.js`` — the shared
    // module that the task queue reads too, so both places always show
    // the same number.
    function clampProgress(value) {
        return Progress.clampProgress(value);
    }

    /**
     * Parse a stored timestamp into milliseconds.
     *
     * The queue stores ``YYYY-MM-DD HH:MM:SS`` in *local* time (SQLite's
     * ``datetime('now','localtime')``), so the string is parsed as local
     * time — the counterpart of ``task_queue._parse_timestamp``.
     */
    function parseTimestamp(value) {
        return Progress.parseTimestamp(value);
    }

    // ── The aspect ratio of the requested output ─────────────────────

    /**
     * The width/height ratio of the output the user asked for.
     *
     * Ported from OpenTu ``parseSizeToPixels`` (utils/size-ratio.ts:5-29):
     * a "16x9" token means a 16:9 frame, and OpenTu turns it into
     * 400 × 225 pixels. Magpie keeps the *ratio* instead of the pixel
     * size, because the gallery column is fluid.
     *
     * The task row already carries the normalised size — the backend's
     * ``_normalize_size_params()`` writes ``aspectRatio`` / ``width`` /
     * ``height`` into ``params``.
     *
     * The order matters. The *requested* ratio wins over the requested
     * pixel size, because the pixel size is rounded to a multiple of 64
     * for the upstream API (a "3:2" frame is asked for as 1024x704, which
     * is 1.4545 rather than 1.5) — the card must reserve the room the
     * user asked for, not the room the rounding produced. The real size
     * of the finished media wins over both, since that is what the image
     * actually is.
     */
    function resolveAspectRatio(task) {
        var params = (task && task.params) || {};
        var result = task && task.result ? task.result : {};

        // 1. The real size of the produced media — it is known for sure.
        var measured = [result.width, result.height];
        if (isPositivePair(measured)) {
            return measured[0] / measured[1];
        }

        // 2. The ratio the user picked, kept verbatim by the backend.
        var tokens = [params.aspectRatio, params.size];
        for (var t = 0; t < tokens.length; t++) {
            var ratio = parseRatioToken(tokens[t]);
            if (ratio) return ratio;
        }

        // 3. The requested pixel size.
        var requested = [params.width, params.height];
        if (isPositivePair(requested)) {
            return requested[0] / requested[1];
        }

        return DEFAULT_RATIO;
    }

    function isPositivePair(pair) {
        var width = Number(pair[0]);
        var height = Number(pair[1]);
        return isFinite(width) && isFinite(height) && width > 0 && height > 0;
    }

    /**
     * Turn a size token into a width/height ratio.
     *
     * A token whose two edges are both above 32px is a real pixel size
     * (OpenTu's ``isPixelSize``); everything else is a ratio.
     */
    function parseRatioToken(token) {
        var text = String(token == null ? '' : token).trim().toLowerCase();
        if (!text || text === 'auto' || text === 'adaptive' || text === 'default') {
            return null;
        }
        var match = text.match(/^(\d+(?:\.\d+)?)[:x](\d+(?:\.\d+)?)$/);
        if (!match) return null;
        var width = parseFloat(match[1]);
        var height = parseFloat(match[2]);
        if (!(width > 0) || !(height > 0)) return null;
        return width / height;
    }

    // ── The progress of a running task ────────────────────────────────

    /**
     * The progress shown on the card.
     *
     * The calculation lives in ``task-progress.js`` — the same module
     * the task queue reads — so the card in the gallery and the overlay
     * in the queue always show the same number.
     */
    function resolveDisplayProgress(task, now) {
        return Progress.resolveTaskDisplayProgress(task, { now: now });
    }

    /**
     * The phase of a task — OpenTu's ``ImageGenerationAnchorPhase``.
     */
    function resolvePhase(task) {
        return Progress.resolvePhase(task);
    }

    /**
     * The progress mode — OpenTu's ``ImageGenerationProgressMode``.
     */
    function resolveProgressMode(task, progress) {
        return Progress.resolveProgressMode(task, progress);
    }

    /**
     * The label under the ring.
     */
    function resolveStatusText(task, progress) {
        return Progress.resolveStatusText(task, progress);
    }

    /**
     * The tone of the card — OpenTu's ``ImageGenerationProgressTone``.
     */
    function resolveTone(task) {
        var status = (task && task.status) || 'pending';
        if (status === 'failed' || status === 'cancelled') return 'danger';
        if (status === 'completed') return 'success';
        return 'default';
    }

    // ── Rendering ─────────────────────────────────────────────────────

    /**
     * The markup of one placeholder card.
     *
     * The shape follows OpenTu's ``ImageGenerationAnchorContent``: a
     * glowing ring with the percentage in the middle, the phase copy
     * under it and — on a failed card — the failure block (the raw error,
     * the copyable task id and the details link).
     *
     * Two things OpenTu's anchor does *not* have are deliberately left
     * out here as well:
     *
     *   - the bottom progress bar. That bar belongs to OpenTu's
     *     ``TaskProgressOverlay``, a different component; the anchor
     *     carries the progress in its ring only.
     *   - the action row on a running card. OpenTu only shows the
     *     actions on a failed card (``showActions = phase === 'failed'
     *     || detailsOpen || selected``), so a running card carries no
     *     buttons at all.
     */
    function renderCard(task) {
        var progress = resolveDisplayProgress(task);
        var tone = resolveTone(task);
        var progressMode = resolveProgressMode(task, progress);
        var statusText = resolveStatusText(task, progress);
        var ratio = resolveAspectRatio(task);
        var status = task.status || 'pending';
        var isActive = ACTIVE_STATUSES.indexOf(status) >= 0;
        var isFailed = status === 'failed' || status === 'cancelled';
        var isCompleted = status === 'completed';

        var prompt = String(task.prompt || '').trim();

        // The ring — OpenTu's progress display has three modes:
        // ``determinate`` (a ring with the percentage), ``indeterminate``
        // (a spinning pulse) and ``hidden`` (no ring at all). A task
        // that has not started yet has no progress to show, so it gets
        // the indeterminate pulse; a failed card keeps the ring too.
        //
        // The markup comes from the shared ``task-progress.js`` module —
        // the very same one the task queue overlay renders — so the card
        // in the gallery and the overlay in the queue are identical.
        var ring = '';
        if (progressMode === 'indeterminate' || (isFailed && progressMode === 'hidden')) {
            ring = Progress.renderProgressDisplay({
                progress: null,
                progressMode: 'indeterminate',
                statusText: '',
                tone: isFailed ? 'danger' : 'default',
                compact: true,
                showRing: true,
                className: 'cgc__progress-display',
            });
        } else if (progressMode === 'determinate') {
            ring = Progress.renderProgressDisplay({
                progress: progress,
                progressMode: 'determinate',
                statusText: '',
                tone: tone,
                compact: true,
                className: 'cgc__progress-display',
            });
        }

        // The failure block — OpenTu shows the raw error, the task id
        // with a copy button and a link that opens the details.
        var errorBlock = '';
        if (isFailed && task.error) {
            errorBlock =
                '<div class="cgc__error">' +
                '<span class="cgc__error-raw" title="' + esc(task.error) + '">' + esc(task.error) + '</span>' +
                '<span class="cgc__error-id">' +
                '<span class="cgc__error-id-text">ID: ' + esc(task.id) + '</span>' +
                '<button type="button" class="cgc__copy" data-cgc-action="copy-id" ' +
                'data-cgc-id="' + esc(task.id) + '" aria-label="复制 ID" title="复制 ID">' +
                COPY_ICON +
                '</button>' +
                '</span>' +
                '<button type="button" class="cgc__error-link" data-cgc-action="details" ' +
                'data-cgc-id="' + esc(task.id) + '">查看详情</button>' +
                '</div>';
        }

        var resultDeleted = isCompleted && !task.imageId && task.resultDeleted;
        var successBlock = '';
        if (isCompleted) {
            successBlock = resultDeleted
                ? '<div class="cgc__success cgc__success--deleted" title="结果图已删除，可重新生成">' +
                    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
                    'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                    '<rect x="3" y="4" width="18" height="16" rx="2.5"></rect>' +
                    '<circle cx="8.5" cy="9" r="1.4"></circle>' +
                    '<path d="m4 17 5-5 3.5 3.5 2.5-2.5 5 5"></path></svg>' +
                    '<span>结果图已删除</span></div>'
                : '<div class="cgc__success">已完成</div>';
        }

        // The action row — OpenTu shows it on a failed card only: the
        // primary action is the retry, the secondary one closes the card.
        var actions = '';
        if (isFailed) {
            actions =
                '<button class="cgc__action cgc__action--primary" data-cgc-action="retry" ' +
                'data-cgc-id="' + esc(task.id) + '">重新生成</button>' +
                '<button class="cgc__action" data-cgc-action="dismiss" ' +
                'data-cgc-id="' + esc(task.id) + '">关闭</button>';
        } else if (resultDeleted) {
            actions =
                '<button class="cgc__action cgc__action--primary" data-cgc-action="retry" ' +
                'data-cgc-id="' + esc(task.id) + '">重新生成</button>';
        }

        return (
            '<div class="cgc cgc--has-ratio cgc--' + esc(status) + ' cgc--tone-' + esc(tone) + '" ' +
            'data-cgc-card="' + esc(task.id) + '" ' +
            'style="--cgc-ratio:' + ratio.toFixed(4) + '">' +
            '<div class="cgc__glow" aria-hidden="true"></div>' +
            '<div class="cgc__surface">' +
            '<div class="cgc__refresh" aria-hidden="true"></div>' +
            '<div class="cgc__grid-bg" aria-hidden="true"></div>' +
            '<div class="cgc__core">' +
            ring +
            '<div class="cgc__status">' + esc(statusText) + '</div>' +
            '</div>' +
            errorBlock +
            successBlock +
            (prompt ? '<div class="cgc__prompt" title="' + esc(prompt) + '">' + esc(prompt) + '</div>' : '') +
            '</div>' +
            (actions ? '<div class="cgc__actions">' + actions + '</div>' : '') +
            '</div>'
        );
    }

    /**
     * The parts of a card that change while the task runs.
     *
     * The card is repainted once a second (the simulated progress moves),
     * and replacing the whole node would detach it from the DOM under the
     * user's cursor — which loses a click and makes the card flicker. So
     * only the volatile pieces are updated.
     *
     * Only what really changed is written. A rewritten ``className`` or
     * ``--cgc-ratio`` invalidates the card's style and re-runs its
     * ``aspect-ratio`` layout, and the masonry observer turns that into a
     * full-gallery re-layout every second.
     */

    /* The volatile nodes of a card, looked up once. The card is repainted
       every second, so a ``querySelector`` per tick is a needless cost. */
    var cardParts = new WeakMap();

    function partsOf(card) {
        var parts = cardParts.get(card);
        if (!parts) {
            parts = {
                percent: card.querySelector('.tqd__percentage'),
                status: card.querySelector('.cgc__status'),
                fill: card.querySelector('.tqd__ring-progress'),
            };
            cardParts.set(card, parts);
        }
        return parts;
    }

    function patchCard(card, task) {
        var progress = resolveDisplayProgress(task);
        var statusText = resolveStatusText(task, progress);
        var tone = resolveTone(task);
        var status = task.status || 'pending';
        var isActive = ACTIVE_STATUSES.indexOf(status) >= 0;

        var className = 'cgc cgc--has-ratio cgc--' + status + ' cgc--tone-' + tone;
        if (card.className !== className) card.className = className;

        var ratio = resolveAspectRatio(task).toFixed(4);
        if (card.style.getPropertyValue('--cgc-ratio') !== ratio) {
            card.style.setProperty('--cgc-ratio', ratio);
        }

        var parts = partsOf(card);

        // The percentage lives in the shared progress display.
        if (parts.percent && progress !== null) {
            var percentText = progress + '%';
            if (parts.percent.textContent !== percentText) {
                parts.percent.textContent = percentText;
            }
        }

        if (parts.status && parts.status.textContent !== statusText) {
            parts.status.textContent = statusText;
        }

        if (parts.fill && isActive && progress !== null) {
            var circumference = 2 * Math.PI * 42;
            parts.fill.style.strokeDasharray = circumference;
            parts.fill.style.strokeDashoffset = circumference * (1 - progress / 100);
        }
    }

    // ── The card layer ────────────────────────────────────────────────

    var State = {
        // The tasks that own a card on the canvas. A task that the user
        // dismissed is remembered so it does not come back on the next
        // event.
        dismissed: {},
        // The moment a task was first seen in a failed state — the failed
        // card expires relative to this, not to the task's start, so a
        // long-running task that fails stays visible for a while.
        failedSeen: {},
        // The same for a task that completed without a picture — the green
        // 「已完成」 card expires relative to this.
        completedSeen: {},
    };

    /**
     * The moment a task failed, in milliseconds.
     *
     * The server knows when the task stopped — ``completedAt`` is written
     * when the task ends, whether it succeeded or not. A task that is
     * still running has no such moment, so ``null`` is returned and the
     * caller falls back to its own bookkeeping.
     */
    function taskFailedAt(task) {
        if (!task) return null;
        if (task.status !== 'failed' && task.status !== 'cancelled') return null;
        var completed = parseTimestamp(task.completedAt);
        if (completed) return completed;
        // A cancelled or failed task without a completion time still has
        // a start time — the failure is at least that old.
        return parseTimestamp(task.startedAt);
    }

    /**
     * The tasks that deserve a card.
     *
     * A running task always gets one. A failed task keeps its card for a
     * while (OpenTu's failed anchor offers a retry), and a finished image
     * task keeps its card until the real image has replaced it in the
     * gallery — the gallery refresh happens right after the task
     * completes, so the card is dropped as soon as the image is on
     * screen.
     */
    function cardTasks() {
        var queue = window.MagpieTaskQueue;
        if (!queue || !queue.state) return [];
        var tasks = queue.state.tasks || [];
        var now = Date.now();
        var result = [];
        for (var i = 0; i < tasks.length; i++) {
            var task = tasks[i];
            if (!task || !task.id) continue;
            if (task.archived) continue;
            // 预览里发起的编辑不进图库网格：它只挂在被编辑原图的
            // 右侧生成信息里（gallery.js 的预览进度图负责显示）。
            // 新任务以 generationContext.surface 为准；带显式 gallery
            // 上下文的任务即使引用了预览封面，也必须留在图库网格。
            var params = task.params || {};
            var ctx = params.generationContext;
            var previewRoute = ctx && typeof ctx === 'object'
                ? ctx.surface === 'preview'
                : !!(params.previewEdit || params.local_edit);
            if (previewRoute) continue;
            if (State.dismissed[task.id]) continue;
            if (ACTIVE_STATUSES.indexOf(task.status) >= 0) {
                // A retried task starts its life over.
                delete State.failedSeen[task.id];
                delete State.completedSeen[task.id];
                result.push(task);
                continue;
            }
            if (task.status === 'completed' && task.type === 'image') {
                // A completed task with no result image is not a gallery
                // item: it belongs in the task queue / generation rail
                // only. This covers both explicitly deleted results and
                // results that were lost before they reached the library.
                delete State.completedSeen[task.id];
                continue;
            }
            if (task.status === 'failed' || task.status === 'cancelled') {
                // A failed card does not clog the grid forever: it lives
                // for a while after the task failed.
                //
                // The expiry is measured against the moment the task
                // *failed* on the server, not against the moment this
                // browser first saw the failure. The latter lives in
                // memory only, so a page reload would hand the card a
                // fresh five minutes and the same failure would pop
                // back onto the canvas on every refresh.
                var failedAt = taskFailedAt(task);
                if (failedAt !== null && now - failedAt > FAILED_CARD_TTL_MS) continue;
                var firstSeen = State.failedSeen[task.id];
                if (firstSeen === undefined) {
                    firstSeen = now;
                    State.failedSeen[task.id] = firstSeen;
                }
                if (now - firstSeen > FAILED_CARD_TTL_MS) continue;
                result.push(task);
            }
        }
        return result;
    }

    /**
     * Draw the cards at the top of the gallery grid.
     *
     * The grid is a masonry grid, so the cards go in front of the first
     * child — the same position OpenTu's anchor takes on the canvas
     * (top-left of the free space).
     *
     * The cards are *patched* rather than replaced: the running cards are
     * repainted once a second (the simulated progress moves), and
     * replacing the nodes would detach them from the DOM under the
     * user's cursor — which loses a click and makes the card flicker.
     * Only a card whose content really changed is swapped.
     */
    function render() {
        var grid = el('grid');
        if (!grid) return;
        // The grid is only the right place for the cards while the gallery
        // is on screen; the folder view has its own grid.
        if (grid.classList.contains('hidden')) return;

        var tasks = cardTasks();
        var byId = {};
        for (var t = 0; t < tasks.length; t++) {
            byId[tasks[t].id] = tasks[t];
        }

        // Drop the cards of the tasks that no longer deserve one.
        //
        // The existing cards are indexed once — looking every card up
        // with a ``querySelector`` per task made the whole pass O(N²).
        var existing = grid.querySelectorAll('[data-cgc-card]');
        var existingById = {};
        for (var i = 0; i < existing.length; i++) {
            var node = existing[i];
            var nodeId = node.getAttribute('data-cgc-card');
            existingById[nodeId] = node;
            if (!byId[nodeId]) {
                node.remove();
                delete existingById[nodeId];
            }
        }

        // Add the missing cards and refresh the ones that are already on
        // the canvas.
        //
        // The new cards are collected first and inserted afterwards, in
        // reverse. Every card goes in front of the grid's first child, so
        // inserting them one by one *reverses* their order — the newest
        // task would end up at the very bottom of the canvas while the
        // oldest one took the top-left corner. Collecting them and
        // inserting them backwards keeps the queue's order (newest
        // first) on the canvas.
        var fresh = [];
        var replaced = false;
        for (var k = 0; k < tasks.length; k++) {
            var task = tasks[k];
            var card = existingById[task.id];
            if (!card) {
                var holder = document.createElement('div');
                holder.innerHTML = renderCard(task);
                var node = holder.firstElementChild;
                if (!node) continue;
                // The signature is stored right away, so the next repaint
                // patches this card instead of rebuilding it.
                node.setAttribute('data-cgc-signature', cardSignature(task));
                fresh.push(node);
                continue;
            }
            // An existing card is patched, not replaced, so it stays in
            // the DOM under the user's cursor.
            var signature = cardSignature(task);
            if (card.getAttribute('data-cgc-signature') !== signature) {
                var scratch = document.createElement('div');
                scratch.innerHTML = renderCard(task);
                var replacement = scratch.firstElementChild;
                if (replacement) {
                    replacement.setAttribute('data-cgc-signature', signature);
                    /* The replacement is a NEW node, so it has none of
                       the grid placement the old one had. Without this the
                       card would drop out of the layout and sit wherever
                       the browser put it — the canvas would show a hole
                       where the card should be. */
                    replacement.style.gridColumn = card.style.gridColumn;
                    replacement.style.gridRowStart = card.style.gridRowStart;
                    replacement.style.gridRowEnd = card.style.gridRowEnd;
                    card.parentNode.replaceChild(replacement, card);
                    bindActions(replacement);
                    card = replacement;
                    replaced = true;
                }
            }
            patchCard(card, task);
        }

        /* The new cards go in front of the grid's first child — the same
           position OpenTu's anchor takes on the canvas (top-left of the
           free space). They are inserted *backwards*, because every
           insertion goes in front: inserting them one by one would
           reverse their order and put the oldest task in the top-left
           corner. */
        for (var f = fresh.length - 1; f >= 0; f--) {
            grid.insertBefore(fresh[f], grid.firstChild);
            bindActions(fresh[f]);
        }

        /* The grid is laid out by ``masonry.js``, which normally notices
           the new cards through its observers. The observers are not
           enough on their own: a browser in the background throttles the
           timers and the frames, so the re-layout can be delayed for
           seconds — and until it happens the new cards sit wherever the
           browser dropped them, at the bottom of the canvas.

           So the grid is laid out right here, synchronously. The cards
           are the only thing that changed, so this is cheap. */
        if ((fresh.length || replaced) && window.MagpieMasonry) {
            window.MagpieMasonry.layout(grid);
        }
    }

    /**
     * The parts of a task that change the *structure* of its card.
     *
     * A card whose signature is unchanged only needs its progress and its
     * phase copy patched; a card whose signature changed (the status
     * flipped, the error arrived) is rebuilt.
     */
    function cardSignature(task) {
        return [
            task.status || '',
            // The phase decides whether the ring shows a percentage, a
            // pulse or nothing at all, so a change of phase rebuilds the
            // card rather than patching it.
            resolvePhase(task),
            task.error || '',
            task.errorCode || '',
            task.type || '',
            task.prompt || '',
        ].join('|');
    }

    /**
     * 把卡片上的动作按钮接上。
     *
     * ``overrides`` 让调用方接管某个动作 —— 批量画布就是这么干的：
     * 画布卡片里的「重试」要**重新提交这张卡**（这样卡片自己的
     * taskId / 状态才会跟着更新），而不是在队列里重试那个旧任务。
     */
    function bindActions(root, overrides) {
        root.querySelectorAll('[data-cgc-action]').forEach(function (btn) {
            btn.addEventListener('click', function (event) {
                event.stopPropagation();
                event.preventDefault();
                var taskId = btn.dataset.cgcId;
                var action = btn.dataset.cgcAction;
                var queue = window.MagpieTaskQueue;
                var custom = overrides && overrides[action];
                if (typeof custom === 'function') {
                    custom(taskId, action, btn);
                    return;
                }
                if (action === 'copy-id') {
                    copyTaskId(taskId);
                    return;
                }
                if (action === 'details') {
                    toggleDetails(root, taskId);
                    return;
                }
                if (!queue) return;
                if (action === 'retry') {
                    queue.retryTask(taskId);
                } else if (action === 'cancel') {
                    queue.cancelTask(taskId);
                } else if (action === 'dismiss') {
                    dismiss(taskId);
                }
            });
        });
    }

    /**
     * Copy the id of a task to the clipboard.
     *
     * OpenTu's failed anchor offers a little copy button next to the task
     * id, so the failure can be reported without retyping it.
     */
    function copyTaskId(taskId) {
        if (!taskId) return;
        if (typeof window.copyText === 'function') {
            window.copyText(taskId).then(function (ok) {
                if (ok && typeof window.showToast === 'function') {
                    window.showToast('已复制 ID');
                }
            });
            return;
        }
        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(taskId).catch(function () {});
        }
    }

    /**
     * Open (or close) the details of a failed card.
     *
     * OpenTu's anchor lists the id, the phase, the shape, the transition,
     * the task, the workflow and the error. Magpie has no workflow, so
     * the panel carries the fields the task row actually has.
     */
    function toggleDetails(root, taskId) {
        var card = root.closest ? root.closest('[data-cgc-card]') : null;
        if (!card) return;
        var panel = card.querySelector('.cgc__details');
        var link = card.querySelector('.cgc__error-link');
        if (panel) {
            panel.remove();
            if (link) link.textContent = '查看详情';
            return;
        }
        var task = findTask(taskId);
        if (!task) return;
        var rows = detailRows(task);
        var html = '<div class="cgc__details">';
        for (var i = 0; i < rows.length; i++) {
            html +=
                '<div class="cgc__detail-row">' +
                '<span class="cgc__detail-label">' + esc(rows[i][0]) + '</span>' +
                '<span class="cgc__detail-value"><span class="cgc__detail-value-text">' +
                esc(rows[i][1]) + '</span></span>' +
                '</div>';
        }
        html += '</div>';
        var holder = document.createElement('div');
        holder.innerHTML = html;
        var panelNode = holder.firstElementChild;
        if (!panelNode) return;
        card.appendChild(panelNode);
        if (link) link.textContent = '收起详情';
    }

    /**
     * The fields of the details panel — OpenTu's detail rows.
     */
    function detailRows(task) {
        var rows = [
            ['编号', task.id || ''],
            ['阶段', task.phase || '—'],
            ['状态', task.status || '—'],
            ['模型', task.model || '—'],
            ['错误', task.error || '无'],
        ];
        if (task.errorCode) rows.splice(4, 0, ['错误码', task.errorCode]);
        return rows;
    }

    /**
     * Look a task up in the queue.
     */
    function findTask(taskId) {
        var queue = window.MagpieTaskQueue;
        if (!queue || !queue.state) return null;
        var tasks = queue.state.tasks || [];
        for (var i = 0; i < tasks.length; i++) {
            if (tasks[i] && tasks[i].id === taskId) return tasks[i];
        }
        return null;
    }

    /**
     * Hide the card of a task for the rest of the session.
     *
     * OpenTu's anchor offers a "不再显示" button that removes the card
     * from the canvas while the task keeps running.
     *
     * The dismissal is kept in ``sessionStorage`` so it survives a reload:
     * a card the user closed should not spring back on the next refresh.
     */
    function dismiss(taskId) {
        if (!taskId) return;
        State.dismissed[taskId] = true;
        saveDismissed();
        render();
    }

    // ── The dismissed cards (persisted) ───────────────────────────────

    var DISMISSED_KEY = 'magpie.progress_card.dismissed';

    /**
     * Read the dismissed task ids back from ``sessionStorage``.
     *
     * The storage may be unavailable (private mode, a disabled store), so
     * every access is guarded — the cards simply come back in that case.
     */
    function loadDismissed() {
        try {
            var raw = window.sessionStorage.getItem(DISMISSED_KEY);
            if (!raw) return {};
            var parsed = JSON.parse(raw);
            return (parsed && typeof parsed === 'object') ? parsed : {};
        } catch (e) {
            return {};
        }
    }

    function saveDismissed() {
        try {
            window.sessionStorage.setItem(
                DISMISSED_KEY, JSON.stringify(State.dismissed));
        } catch (e) {
            // No storage — the dismissal lasts for this page only.
        }
    }

    // ── The simulation ticker ─────────────────────────────────────────

    var ticker = null;

    /**
     * Keep the running cards moving.
     *
     * The simulated progress of an image task is derived from the elapsed
     * time, so the card has to be repainted once a second while any
     * image task is running (OpenTu ``useImageTaskProgress`` ticks every
     * 1000ms — hooks/useImageTaskProgress.ts:7).
     */
    function syncTicker() {
        var needs = cardTasks().some(function (task) {
            return task.type === 'image' && ACTIVE_STATUSES.indexOf(task.status) >= 0;
        });
        if (needs && !ticker) {
            ticker = setInterval(render, 1000);
        } else if (!needs && ticker) {
            clearInterval(ticker);
            ticker = null;
        }
    }

    // ── Bootstrapping ─────────────────────────────────────────────────

    function init() {
        var queue = window.MagpieTaskQueue;
        if (!queue) return;

        // The cards the user closed in a previous page load stay closed.
        State.dismissed = loadDismissed();

        // Every task event repaints the cards — that is how the card
        // appears the moment the task is created and how it follows the
        // phase changes the server pushes.
        queue.onTasksChanged(function () {
            render();
            syncTicker();
        });

        // The gallery refreshes wipe the grid, so the cards are put back
        // after every refresh — ``gallery.js`` calls ``render()`` at the
        // end of ``loadImages()``.
        render();
        syncTicker();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.MagpieProgressCard = {
        state: State,
        render: render,
        dismiss: dismiss,
        // Exposed for the parity tests and for the debug scripts.
        resolveAspectRatio: resolveAspectRatio,
        resolveDisplayProgress: resolveDisplayProgress,
        resolveStatusText: resolveStatusText,
        renderCard: renderCard,
        // The tasks that deserve a card — the tests need it to check the
        // expiry of the card that never got its picture.
        cardTasks: cardTasks,
        // 批量画布把同一张进度卡塞进卡片预览区 —— 它要自己接管
        // 「重试」动作（重试那张卡，而不是队列里的旧任务）。
        bindActions: bindActions,
        // **就地**更新一张已有的进度卡 —— 只改会变的那几个节点
        // （百分比、状态文案、进度环），不重建整张卡。
        //
        // 为什么需要它：进度卡每秒刷新一次。整张重建的话，SVG
        // 每秒被拆一次重建一次 —— 浪费，而且在用户鼠标底下抖。
        //
        // 批量画布的进度卡就是这么刷新的（见 ``paintProgressCards``）。
        patchCard: patchCard,
    };
})();
