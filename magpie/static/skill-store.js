/**
 * MagpieSkillStore — the thin client for ``/api/skills``.
 *
 * Every failure comes back as an ``Error`` whose message is what the
 * server said — the windows show that message to the user verbatim.
 *
 * ── The change signal ────────────────────────────────────────────────
 *
 * Three surfaces show the skill library: the composer's list, the
 * 「全部」 picker panel and the 技能 window. They each kept their own
 * copy of the list, so deleting a skill in the window left it in the
 * picker until that panel happened to be reopened.
 *
 * The store is the one place that talks to the server, so it is also
 * the one place that knows **when** the library changed. Every write
 * fires ``MagpieSkillStore.onChange``, and every surface subscribes to
 * it and reloads. That makes the three views show the same library by
 * construction instead of by coincidence.
 */

(function (window) {
    'use strict';

    function api(path, options) {
        return fetch(path, options).then(async (response) => {
            let payload = null;
            try {
                payload = await response.json();
            } catch (_err) {
                payload = null;
            }
            if (!response.ok || (payload && payload.ok === false)) {
                const detail = (payload && (payload.error || payload.detail))
                    || ('request failed (' + response.status + ')');
                throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
            }
            return payload;
        });
    }

    /**
     * Send a JSON body to ``path``.
     *
     * The path and the method are separate arguments: the path is what
     * gets fetched, the method is the HTTP verb. Passing the verb as the
     * path makes every write request go to ``/POST`` and 404.
     */
    function json(path, method, body) {
        return api(path, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {}),
        });
    }

    const store = {
        /** All skills. */
        list: function () {
            return api('/api/skills').then((payload) => payload.skills || []);
        },

        /** One skill with every file's content. */
        get: function (name) {
            return api('/api/skills/' + encodeURIComponent(name))
                .then((payload) => payload.skill || null);
        },

        /** Create a skill. Fails when it already exists. */
        create: function (data) {
            return json('/api/skills', 'POST', {
                name: data.name,
                description: data.description || '',
                files: data.files || [],
                enabled: !!data.enabled,
                overwrite: !!data.overwrite,
                meta: data.meta || null,
            }).then((payload) => {
                fireChange('create');
                return payload.skill || null;
            });
        },

        /** Update a skill. Only the listed files are replaced. */
        update: function (name, data) {
            return json('/api/skills/' + encodeURIComponent(name), 'PUT', {
                description: data.description,
                files: data.files || [],
                meta: data.meta || null,
            }).then((payload) => {
                fireChange('update');
                return payload.skill || null;
            });
        },

        /** Delete a skill. */
        remove: function (name) {
            return api('/api/skills/' + encodeURIComponent(name), { method: 'DELETE' })
                .then((payload) => {
                    fireChange('remove', name);
                    return payload;
                });
        },

        /** Enable or disable a skill. */
        setEnabled: function (name, enabled) {
            return json('/api/skills/' + encodeURIComponent(name) + '/enabled',
                'POST', { enabled: !!enabled })
                .then((payload) => {
                    fireChange('enabled', name);
                    return payload;
                });
        },

        /** Star / unstar a skill. The 「收藏我的」 group reads this. */
        setFavorite: function (name, favorite) {
            return json('/api/skills/' + encodeURIComponent(name) + '/favorite',
                'POST', { favorite: !!favorite })
                .then((payload) => {
                    fireChange('favorite', name);
                    return payload;
                });
        },

        /**
         * 给技能设一个中文显示名。
         *
         * 目录名（name）是路径，必须是英文的安全标识；显示名只是界面上
         * 的一行字，可以是中文。传空串表示清除中文名。
         */
        setDisplayName: function (name, displayName) {
            return json('/api/skills/' + encodeURIComponent(name) + '/display-name',
                'POST', { displayName: displayName || '' })
                .then((payload) => {
                    fireChange('display-name', name);
                    return payload;
                });
        },

        /**
         * 给技能目录改名。
         *
         * 目录名是磁盘上的路径，所以新名字还是英文的安全标识。想显示中文
         * 用 ``setDisplayName``。
         */
        rename: function (name, newName) {
            return json('/api/skills/' + encodeURIComponent(name) + '/rename',
                'POST', { newName: newName || '' })
                .then((payload) => {
                    fireChange('rename', name);
                    return payload;
                });
        },

        /** Ask the LLM for a skill draft. Nothing is written to disk. */
        draft: function (idea, model) {
            return json('/api/skills/draft', 'POST',
                { idea: idea, model: model || '' });
        },

        /** Run a script inside an enabled skill. */
        run: function (name, script, args, timeout) {
            return json('/api/skills/' + encodeURIComponent(name) + '/run', 'POST', {
                script: script,
                args: args || '',
                timeout: timeout || 60,
            });
        },

        /** The ready-made skill templates. */
        templates: function () {
            return api('/api/skills/templates')
                .then((payload) => payload.templates || []);
        },

        /** Install a template into the skill library. Never overwrites. */
        installTemplate: function (name) {
            return json('/api/skills/templates/' + encodeURIComponent(name)
                + '/install', 'POST', {})
                .then((payload) => {
                    fireChange('install', name);
                    return payload;
                });
        },

        /**
         * 导出一个技能，返回 zip 包的 blob。
         *
         * 服务端已经把技能目录打好了包，所以这里拿到的就是一个可以
         * 直接存到磁盘的 zip 文件。
         */
        exportSkill: function (name) {
            return fetch('/api/skills/' + encodeURIComponent(name) + '/export')
                .then(async (response) => {
                    if (!response.ok) {
                        let detail = '';
                        try {
                            const payload = await response.json();
                            detail = payload.detail || payload.error || '';
                        } catch (_err) {
                            detail = '';
                        }
                        throw new Error(detail || ('导出失败（HTTP ' + response.status + '）'));
                    }
                    return response.blob();
                });
        },

        /**
         * 解开一个 zip 技能包，返回里面的文件列表。
         *
         * **不落盘** —— 只是给导入对话框预览用，用户确认之后才写进
         * 技能库。
         */
        previewPackage: function (file) {
            const form = new FormData();
            form.append('file', file, file.name || 'skill.zip');
            return fetch('/api/skills/package/preview', {
                method: 'POST',
                body: form,
            }).then(async (response) => {
                let payload = null;
                try {
                    payload = await response.json();
                } catch (_err) {
                    payload = null;
                }
                if (!response.ok || (payload && payload.ok === false)) {
                    const detail = (payload && (payload.error || payload.detail))
                        || ('读取技能包失败（HTTP ' + response.status + '）');
                    throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
                }
                return {
                    files: (payload && payload.files) || [],
                    suggestedName: (payload && payload.suggestedName) || '',
                };
            });
        },
    };

    /* ── The change signal ───────────────────────────────────────────── */

    const listeners = [];

    /**
     * Announce that the skill library changed.
     *
     * ``reason`` is what happened ('create', 'remove', …) and ``name`` is
     * the skill it happened to. Listeners use them to decide how much
     * work to do — a delete only has to drop one entry, but a full
     * reload is simpler and the list is tiny.
     */
    function fireChange(reason, name) {
        listeners.slice().forEach((listener) => {
            try {
                listener(reason || '', name || '');
            } catch (_err) {
                // One broken listener must not stop the others.
            }
        });
    }

    /**
     * Subscribe to library changes.
     *
     * Returns an unsubscribe function, so a surface that is torn down
     * (the chat panel is remounted when the drawer reopens) can drop
     * its listener instead of leaking it.
     */
    store.subscribe = function (listener) {
        if (typeof listener !== 'function') return function () {};
        listeners.push(listener);
        return function () {
            const index = listeners.indexOf(listener);
            if (index >= 0) listeners.splice(index, 1);
        };
    };

    window.MagpieSkillStore = store;
})(window);
