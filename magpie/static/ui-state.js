/* ═══════════════════════════════════════════════════════════════════
   Magpie — UI state persistence
   ═══════════════════════════════════════════════════════════════════

   Magpie has three pieces of view state that a reload used to throw
   away:

     • the workspace sidebar tab — 项目 / 角色库 / 智能流 / 队列
       (``gallery.js`` — ``wsActiveTab``)
     • the gallery view — which project is open, the search query and
       the filters (``gallery.js`` — ``currentView`` / ``currentFilter``)
     • the task queue panel — its tab, the type filter and the query
       (``task-queue.js`` — ``QueueState``)

   OpenTu keeps its view state the same way: the active tab of the
   project drawer is written to ``localStorage`` on every change and
   read back when the drawer mounts.

       packages/drawnix/src/components/project-drawer/ProjectDrawer.tsx:134-141
           const saveProjectDrawerTab = (tab: ProjectDrawerTab) => {
               try {
                   localStorage.setItem(PROJECT_DRAWER_ACTIVE_TAB_KEY, tab);
               } catch {
                   // 忽略 localStorage 错误
               }
           };

   The state is kept in ``localStorage`` (not ``sessionStorage``) so
   it survives a full browser restart as well — the user comes back to
   the panel they were working in.

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function (window) {
    'use strict';

    // The prefix of every key this module owns — it keeps the storage
    // of a single feature in one namespace.
    const NAMESPACE = 'magpie.ui.';

    /**
     * Read a JSON value from ``localStorage``.
     *
     * A missing key, a broken value or an unavailable storage all
     * resolve to the fallback — the view then simply starts fresh.
     */
    function read(key, fallback) {
        try {
            const raw = window.localStorage.getItem(NAMESPACE + key);
            if (!raw) return fallback;
            const parsed = JSON.parse(raw);
            return parsed === null || parsed === undefined ? fallback : parsed;
        } catch (_err) {
            return fallback;
        }
    }

    /**
     * Write a JSON value to ``localStorage``.
     *
     * The write is silently dropped when the storage is unavailable —
     * a full disk must not break the view.
     */
    function write(key, value) {
        try {
            window.localStorage.setItem(NAMESPACE + key, JSON.stringify(value));
        } catch (_err) { /* localStorage unavailable — degrade silently */ }
    }

    function remove(key) {
        try {
            window.localStorage.removeItem(NAMESPACE + key);
        } catch (_err) { /* localStorage unavailable — degrade silently */ }
    }

    /**
     * Read an object and keep only the keys the caller accepts.
     *
     * A stored value is written by an older version of the app, so it
     * may carry fields that no longer exist — or may be missing fields
     * that do. Only the known keys are kept, and only when their type
     * matches.
     *
     * The shape maps a field to the type it must have — either a
     * ``typeof`` name, or a validator function for the fields whose
     * type alone is not enough (a nullable id, for instance). The
     * defaults are separate, so a missing field falls back to a plain
     * value instead of to its validator.
     */
    function readObject(key, shape, defaults) {
        const fallback = Object.assign({}, defaults || {});
        const stored = read(key, null);
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
            return fallback;
        }
        const next = Object.assign({}, fallback);
        Object.keys(shape).forEach((field) => {
            if (!(field in stored)) return;
            const expected = shape[field];
            const value = stored[field];
            if (typeof expected === 'function') {
                if (expected(value)) next[field] = value;
                return;
            }
            if (typeof value === expected) next[field] = value;
        });
        return next;
    }

    /**
     * A validator for a nullable number — an id that may be absent.
     */
    function optionalNumber(value) {
        if (value === null || value === undefined) return true;
        return typeof value === 'number' && Number.isFinite(value);
    }

    /**
     * A validator for a nullable string.
     */
    function optionalString(value) {
        if (value === null || value === undefined) return true;
        return typeof value === 'string';
    }

    window.MagpieUiState = {
        NAMESPACE: NAMESPACE,
        read: read,
        write: write,
        remove: remove,
        readObject: readObject,
        optionalNumber: optionalNumber,
        optionalString: optionalString,
    };
})(window);
