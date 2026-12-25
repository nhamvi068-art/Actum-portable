/* ═══════════════════════════════════════════════════════════════════
   Magpie — shared task progress (OpenTu 1.1.29 parity)
   ═══════════════════════════════════════════════════════════════════

   Magpie shows the progress of a running task in *two* places:

     • the gallery grid — the placeholder card (``progress-card.js``)
     • the task queue panel — the preview overlay (``task-queue.js``)

   Both must show the *same* number, so the calculation lives here and
   both modules read it.

   Ported from OpenTu 1.1.29:

     • utils/image-task-progress.ts
         → IMAGE_GENERATION_ESTIMATE_MS, IMAGE_GENERATION_MAX_PROGRESS
           calculateSimulatedImageProgress(), resolveImageTaskDisplayProgress()
           getImageTaskProgressStatusText()
     • hooks/useImageTaskProgress.ts
         → the per-type branch: video / audio report the *real* progress,
           image tasks are *simulated*, everything else falls back to the
           reported progress
     • components/shared/ImageGenerationProgressDisplay.tsx
         → the ring, the percentage and the status text
     • utils/image-generation-anchor-view-model.ts
         → deriveImageGenerationAnchorPhase(), the progress modes

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    // ── Constants (OpenTu parity) ────────────────────────────────────

    // OpenTu image-task-progress.ts:1 — a 5-minute estimate drives the
    // simulated progress of an image task that reports no progress itself.
    var IMAGE_GENERATION_ESTIMATE_MS = 5 * 60 * 1000;

    // OpenTu image-task-progress.ts:2 — the simulation never reaches 100:
    // the last 10% are reserved for "the image is being downloaded".
    var IMAGE_GENERATION_MAX_PROGRESS = 90;

    // OpenTu TaskProgressOverlay.tsx:100-103 — the content of the overlay
    // is scaled to fit the preview box; these are the size it was drawn
    // for and the limits of the scale.
    var BASE_CONTENT_HEIGHT = 90;
    var BASE_CONTENT_WIDTH = 80;
    var MIN_SCALE = 0.5;
    var MAX_SCALE = 1.2;

    // OpenTu image-task-progress.ts:76-79 — the phase copy of a running
    // image task, keyed by the simulated progress.
    var IMAGE_PROGRESS_TEXT = {
        analyze: '分析提示词...',
        generating: '生成中...',
        refining: '优化细节...',
        almost: '即将完成...',
    };

    // The phase copy of the other task types (OpenTu
    // TaskProgressOverlay.tsx:147-168).
    var VIDEO_PROGRESS_TEXT = ['准备中...', '生成中...', '渲染中...', '即将完成...'];
    var AUDIO_PROGRESS_TEXT = ['提交任务...', '生成旋律...', '渲染音轨...', '整理结果...'];

    // OpenTu's centre labels — the copy shown in the ring when there is
    // no progress to report (ImageGenerationAnchorContent.tsx:36-44).
    var PHASE_CENTER_LABELS = {
        submitted: '等待执行',
        queued: '等待执行',
        generating: '生成中',
        developing: '正在显影',
        inserting: '正在显现',
        completed: '',
        failed: '生成失败',
    };

    // ── Helpers ──────────────────────────────────────────────────────

    function clampProgress(value) {
        var numeric = Number(value);
        if (!isFinite(numeric)) return 0;
        return Math.max(0, Math.min(100, Math.round(numeric)));
    }

    function easeOutCubic(t) {
        return 1 - Math.pow(1 - t, 3);
    }

    /**
     * Parse a stored timestamp into milliseconds.
     *
     * The queue stores ``YYYY-MM-DD HH:MM:SS`` in *local* time (SQLite's
     * ``datetime('now','localtime')``), so the string is parsed as local
     * time. A bare number is seconds unless it is already in
     * milliseconds.
     */
    function parseTimestamp(value) {
        if (!value) return null;
        if (typeof value === 'number' && isFinite(value)) {
            return value > 1e12 ? value : value * 1000;
        }
        var text = String(value).trim();
        if (!text) return null;
        if (/^\d+$/.test(text)) {
            var numeric = Number(text);
            return numeric > 1e12 ? numeric : numeric * 1000;
        }
        var match = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
        if (!match) return null;
        return new Date(
            Number(match[1]), Number(match[2]) - 1, Number(match[3]),
            Number(match[4]), Number(match[5]), Number(match[6])
        ).getTime();
    }

    // ── The progress itself ──────────────────────────────────────────

    /**
     * The simulated progress of a running image task.
     *
     * OpenTu image-task-progress.ts:15-21 — the image APIs report nothing
     * until the very end, so the progress eases towards 90% over the
     * estimated duration.
     */
    function calculateSimulatedImageProgress(startedAt, estimatedDuration, maxProgress) {
        // A negative or non-numeric estimate would make the division
        // produce a negative or ``NaN`` progress — the bar would jump
        // backwards or disappear. The default is used instead.
        var duration = (typeof estimatedDuration === 'number' && isFinite(estimatedDuration) && estimatedDuration > 0)
            ? estimatedDuration
            : IMAGE_GENERATION_ESTIMATE_MS;
        var ceiling = (typeof maxProgress === 'number' && isFinite(maxProgress) && maxProgress >= 0)
            ? maxProgress
            : IMAGE_GENERATION_MAX_PROGRESS;
        var elapsed = Math.max(0, Date.now() - startedAt);
        var rawProgress = Math.min(elapsed / duration, 1);
        return Math.floor(easeOutCubic(rawProgress) * ceiling);
    }

    /**
     * The progress of an image task, with the download phase folded in.
     *
     * OpenTu image-task-progress.ts:30-63 — when the result exists but is
     * still loading, the last 10% belong to the download.
     */
    function resolveImageTaskDisplayProgress(options) {
        var startedAt = options.startedAt;
        var fallbackProgress = options.fallbackProgress;
        var mediaUrl = options.mediaUrl;
        var isImageLoading = options.isImageLoading || false;
        var imageLoadProgress = options.imageLoadProgress || 0;

        if (mediaUrl && isImageLoading) {
            return clampProgress(
                IMAGE_GENERATION_MAX_PROGRESS +
                    Math.floor((Math.max(0, imageLoadProgress) * 10) / 100)
            );
        }

        if (typeof startedAt === 'number') {
            return calculateSimulatedImageProgress(startedAt);
        }

        if (typeof fallbackProgress === 'number') {
            return clampProgress(fallbackProgress);
        }

        return null;
    }

    /**
     * The progress of a task, whatever its type.
     *
     * OpenTu hooks/useImageTaskProgress.ts:84-105 —
     *   video / audio  the real progress the API reports
     *   image          the simulated progress
     *   everything else the reported progress, or nothing at all
     */
    function resolveTaskDisplayProgress(task, options) {
        var opts = options || {};
        if (!task) return null;

        var status = task.status || 'pending';
        if (status === 'completed') return 100;
        if (status === 'failed' || status === 'cancelled') {
            var failed = Number(task.progress);
            return isFinite(failed) ? clampProgress(failed) : null;
        }

        var type = task.type || 'image';

        if (type === 'video' || type === 'audio') {
            var real = Number(task.progress);
            // No progress reported: the task is running, but how far it
            // got is unknown. ``null`` says exactly that — a hard 0% would
            // claim the task has just started, which is not true.
            return isFinite(real) ? clampProgress(real) : null;
        }

        if (type !== 'image') {
            var reported = Number(task.progress);
            return isFinite(reported) ? clampProgress(reported) : null;
        }

        var startedAt = parseTimestamp(task.startedAt);
        if (startedAt !== null) {
            return calculateSimulatedImageProgress(startedAt);
        }

        return resolveImageTaskDisplayProgress({
            fallbackProgress: Number(task.progress),
            mediaUrl: opts.mediaUrl,
            isImageLoading: opts.isImageLoading,
            imageLoadProgress: opts.imageLoadProgress,
        });
    }

    /**
     * The phase of a task — OpenTu's ``ImageGenerationAnchorPhase``.
     *
     *   submitted  the task is queued and has not been sent yet
     *   queued     the task is being submitted
     *   generating the task is running
     *   completed  the task is done
     *   failed     the task failed
     *
     * (utils/image-generation-anchor-view-model.ts:265-355)
     */
    function resolvePhase(task) {
        var status = (task && task.status) || 'pending';
        if (status === 'completed') return 'completed';
        if (status === 'failed' || status === 'cancelled') return 'failed';
        if (status === 'processing') {
            // OpenTu: a task that is still being submitted is "queued",
            // everything after that is "generating".
            return (task.phase || '') === 'submitting' ? 'queued' : 'generating';
        }
        return 'submitted';
    }

    /**
     * The progress mode — OpenTu's ``ImageGenerationProgressMode``.
     *
     *   determinate   the ring shows a percentage
     *   indeterminate the ring pulses, there is no number to show
     *   hidden        no ring at all
     *
     * A task that has not been sent yet has no progress to report, so it
     * gets the indeterminate pulse; a running task that reports progress
     * gets the percentage.
     *
     * (utils/image-generation-anchor-view-model.ts:421-427)
     */
    function resolveProgressMode(task, progress) {
        var phase = resolvePhase(task);
        if (phase === 'queued' || phase === 'generating') {
            return progress !== null && progress !== undefined ? 'determinate' : 'indeterminate';
        }
        if (phase === 'submitted') return 'indeterminate';
        return 'hidden';
    }

    /**
     * The label under the ring.
     *
     * Ported from OpenTu ``getImageTaskProgressStatusText``
     * (utils/image-task-progress.ts:65-79) and the per-type copy of
     * ``TaskProgressOverlay`` (components/task-queue/TaskProgressOverlay.tsx:147-168).
     *
     * When there is no progress to report, OpenTu falls back to the
     * label of the phase (``PHASE_CENTER_LABELS``,
     * components/image-generation-anchor/ImageGenerationAnchorContent.tsx:36-44).
     */
    function resolveStatusText(task, progress) {
        var type = (task && task.type) || 'image';
        var phase = resolvePhase(task);

        // A finished or failed card has no progress to report, so the
        // label comes from the phase (OpenTu falls back to
        // ``PHASE_CENTER_LABELS`` whenever the ring is hidden).
        if (phase === 'failed') return PHASE_CENTER_LABELS.failed;
        if (phase === 'completed') return PHASE_CENTER_LABELS.completed;

        var mode = resolveProgressMode(task, progress);
        if (mode === 'indeterminate') {
            return PHASE_CENTER_LABELS[phase] || '';
        }

        if (progress === null || progress === undefined) {
            return PHASE_CENTER_LABELS[phase] || '';
        }

        if (type === 'audio') {
            return AUDIO_PROGRESS_TEXT[pickStage(progress)];
        }
        if (type === 'video') {
            return VIDEO_PROGRESS_TEXT[pickStage(progress)];
        }
        if (type === 'text') {
            return progress < 10 ? '提交任务...' : '生成中...';
        }
        if (progress < 30) return IMAGE_PROGRESS_TEXT.analyze;
        if (progress < 60) return IMAGE_PROGRESS_TEXT.generating;
        if (progress < 90) return IMAGE_PROGRESS_TEXT.refining;
        return IMAGE_PROGRESS_TEXT.almost;
    }

    function pickStage(progress) {
        if (progress < 10) return 0;
        if (progress < 50) return 1;
        if (progress < 90) return 2;
        return 3;
    }

    // ── The markup of the progress display ───────────────────────────

    /**
     * The ring, the percentage and the status text.
     *
     * Ported from OpenTu ``ImageGenerationProgressDisplay``
     * (components/shared/ImageGenerationProgressDisplay.tsx:42-111).
     * The same markup is used by the queue overlay and by the gallery
     * card, which is why the two always agree.
     */
    function renderProgressDisplay(options) {
        var progress = options.progress;
        var progressMode = options.progressMode || 'determinate';
        var statusText = options.statusText || '';
        var tone = options.tone || 'default';
        var compact = options.compact !== false;
        var showRing = options.showRing;
        var className = options.className || '';

        var normalized = clampProgress(progress);
        var isDeterminate = progressMode === 'determinate';
        // OpenTu: the ring shows unless the mode hides it — but the
        // danger tone always keeps it (ImageGenerationProgressDisplay.tsx:47-48).
        var shouldShowRing = typeof showRing === 'boolean'
            ? showRing
            : (progressMode !== 'hidden' || tone === 'danger');

        var classes = [
            'tqd',
            'tqd--' + tone,
            'tqd--' + progressMode,
        ];
        if (compact) classes.push('tqd--compact');
        if (!shouldShowRing) classes.push('tqd--no-ring');
        if (className) classes.push(className);

        var html = '<div class="' + classes.join(' ') + '">';

        if (shouldShowRing) {
            if (isDeterminate) {
                var circumference = 2 * Math.PI * 42;
                var offset = circumference * (1 - normalized / 100);
                html +=
                    '<div class="tqd__ring">' +
                    '<svg viewBox="0 0 100 100" class="tqd__ring-svg">' +
                    '<circle class="tqd__ring-bg" cx="50" cy="50" r="42" fill="none" stroke-width="6"></circle>' +
                    '<circle class="tqd__ring-progress" cx="50" cy="50" r="42" fill="none" stroke-width="6" ' +
                    'stroke-linecap="round" style="stroke-dasharray:' + circumference + ';stroke-dashoffset:' + offset + '"></circle>' +
                    '</svg>' +
                    '<div class="tqd__percentage">' + normalized + '%</div>' +
                    '</div>';
            } else {
                html += '<div class="tqd__ring tqd__ring--pulse"><span class="tqd__pulse"></span></div>';
            }
        }

        if (statusText) {
            html += '<div class="tqd__status">' + escapeHtml(statusText) + '</div>';
        }

        html += '</div>';
        return html;
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    /**
     * The scale of the overlay content, so it always fits its box.
     *
     * OpenTu TaskProgressOverlay.tsx:99-134.
     */
    function computeOverlayScale(width, height) {
        var availableHeight = height - 10;
        var availableWidth = width - 20;
        var scaleByHeight = availableHeight / BASE_CONTENT_HEIGHT;
        var scaleByWidth = availableWidth / BASE_CONTENT_WIDTH;
        var scale = Math.min(scaleByHeight, scaleByWidth, MAX_SCALE);
        return Math.max(scale, MIN_SCALE);
    }

    window.MagpieTaskProgress = {
        IMAGE_GENERATION_ESTIMATE_MS: IMAGE_GENERATION_ESTIMATE_MS,
        IMAGE_GENERATION_MAX_PROGRESS: IMAGE_GENERATION_MAX_PROGRESS,
        IMAGE_PROGRESS_TEXT: IMAGE_PROGRESS_TEXT,
        VIDEO_PROGRESS_TEXT: VIDEO_PROGRESS_TEXT,
        AUDIO_PROGRESS_TEXT: AUDIO_PROGRESS_TEXT,
        PHASE_CENTER_LABELS: PHASE_CENTER_LABELS,
        clampProgress: clampProgress,
        parseTimestamp: parseTimestamp,
        easeOutCubic: easeOutCubic,
        calculateSimulatedImageProgress: calculateSimulatedImageProgress,
        resolveImageTaskDisplayProgress: resolveImageTaskDisplayProgress,
        resolveTaskDisplayProgress: resolveTaskDisplayProgress,
        resolvePhase: resolvePhase,
        resolveProgressMode: resolveProgressMode,
        resolveStatusText: resolveStatusText,
        pickStage: pickStage,
        renderProgressDisplay: renderProgressDisplay,
        computeOverlayScale: computeOverlayScale,
    };
})();
