/* ═══════════════════════════════════════════════════════════════════
   Magpie — the gallery context the composer needs

   The AI composer lives on the same page as the gallery, so it can see
   which project (folder) the user is looking at. That context decides
   where things land:

     • a reference image uploaded through the composer goes into the
       project the user is looking at
     • a generated image ends up in the same project

   OpenTu keeps the same coupling — its composer writes into the current
   project of the project drawer
   (packages/drawnix/src/components/ai-input/AIInputBar.tsx).

   This module is the single source of truth for that context:

     • ``gallery.js`` publishes it whenever the user opens a project
     • ``ai-input-bar.js`` reads it when it uploads or submits

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function (window) {
    'use strict';

    // The project the user is looking at. ``null`` means the master
    // library ("所有图片") — pictures then go into the unfiled library.
    let folderId = null;
    let folderName = '';

    // The listeners waiting for a context change.
    const listeners = [];

    /**
     * The project the user is looking at.
     *
     * ``null`` for the master library — the picture then lands in the
     * unfiled library instead of a project.
     */
    function getFolderId() {
        return folderId;
    }

    /** The name of the current project (empty for the master library). */
    function getFolderName() {
        return folderName;
    }

    /** True when a project is open (the master library is not one). */
    function hasFolder() {
        return folderId !== null && folderId !== undefined;
    }

    /**
     * Publish the project the user is looking at.
     *
     * The listeners are notified only when something actually changed, so
     * a re-render of the same project does not trigger a refresh.
     */
    function setFolder(id, name) {
        const nextId = (id === null || id === undefined || id === '')
            ? null
            : Number(id);
        const normalized = (nextId !== null && !Number.isFinite(nextId))
            ? null
            : nextId;
        const nextName = name || '';
        if (normalized === folderId && nextName === folderName) return;
        folderId = normalized;
        folderName = nextName;
        notify();
    }

    /** Forget the project — back to the master library. */
    function clearFolder() {
        setFolder(null, '');
    }

    /**
     * Run a callback whenever the project changes.
     *
     * The callback is run immediately with the current context, so a
     * caller does not have to ask for the current value separately.
     */
    function onChange(callback) {
        if (typeof callback !== 'function') return function () {};
        listeners.push(callback);
        try {
            callback(getFolderId(), getFolderName());
        } catch (_err) {
            // A listener error must not break the others.
        }
        return function off() {
            const index = listeners.indexOf(callback);
            if (index >= 0) listeners.splice(index, 1);
        };
    }

    function notify() {
        listeners.slice().forEach((callback) => {
            try {
                callback(folderId, folderName);
            } catch (_err) {
                // A listener error must not break the others.
            }
        });
    }

    // ── 工作区模式 ─────────────────────────────────────────────────────
    //
    // 'gallery' = 普通图库模式；'batch' = 批量画布模式。
    //
    // 为什么要显式区分：图库助手和批量画布共用一个右侧面板，
    // 但「参考图池 ⇄ 助手」这种**自动同步**只在批量画布里成立。
    // 普通模式下用户随手钉几张图跟画布毫无关系，硬同步只会把
    // 用户的图搅乱。模式是自动同步的**总开关**。
    let workspaceMode = 'gallery';

    const workspaceListeners = [];

    /** 当前的工作区模式（'gallery' / 'batch'）。 */
    function getWorkspaceMode() {
        return workspaceMode;
    }

    /** 切换工作区模式。同一个模式不重复通知。 */
    function setWorkspaceMode(mode) {
        const next = mode === 'batch' ? 'batch' : 'gallery';
        if (next === workspaceMode) return;
        workspaceMode = next;
        notifyWorkspace();
    }

    /**
     * 监听工作区模式的变化。
     *
     * 跟 ``onChange``（项目上下文）分开 —— 两者的语义完全不同，
     * 混在一起的话，取消监听时很容易退订错。
     */
    function onWorkspaceChange(callback) {
        if (typeof callback !== 'function') return function () {};
        workspaceListeners.push(callback);
        try {
            callback(workspaceMode);
        } catch (_err) {
            // A listener error must not break the others.
        }
        return function off() {
            const index = workspaceListeners.indexOf(callback);
            if (index >= 0) workspaceListeners.splice(index, 1);
        };
    }

    function notifyWorkspace() {
        workspaceListeners.slice().forEach((callback) => {
            try {
                callback(workspaceMode);
            } catch (_err) {
                // A listener error must not break the others.
            }
        });
    }

    window.MagpieGalleryContext = {
        getFolderId: getFolderId,
        getFolderName: getFolderName,
        hasFolder: hasFolder,
        setFolder: setFolder,
        clearFolder: clearFolder,
        onChange: onChange,
        getWorkspaceMode: getWorkspaceMode,
        setWorkspaceMode: setWorkspaceMode,
        onWorkspaceChange: onWorkspaceChange,
    };
})(window);
