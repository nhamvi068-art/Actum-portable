/**
 * MagpieModelSelection — 记忆 AI 输入栏的模型选择。
 *
 * Ported from OpenTu's utils/ai-model-selection-storage.ts: the selected
 * model is remembered per generation type in localStorage, so a page reload
 * keeps the model the user picked instead of falling back to the default.
 *
 * Magpie's model id already encodes the channel (`provider::model`), so a
 * single `modelId` field replaces OpenTu's modelId + profileId + vendorHint.
 */

(function (window) {
    'use strict';

    const CACHE_KEY = 'ai_model_selection_cache';
    const PREFERENCES_KEY = 'ai_input_preferences';
    const CANVAS_GENERATION_COUNT_KEY = 'aitu_canvas_generation_count';
    const CANVAS_COUNT_OPTIONS = [1, 2, 3, 4, 5, 10, 20];
    // The composer's 生成类型 menu only offers 图片 and Agent — the video /
    // audio / text types were removed, so they are no longer valid keys.
    const TYPES = ['image', 'agent'];

    function isGenerationType(value) {
        return TYPES.indexOf(value) >= 0;
    }

    function readCache() {
        try {
            const raw = window.localStorage.getItem(CACHE_KEY);
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return {};
            const next = {};
            Object.keys(parsed).forEach((key) => {
                const value = parsed[key];
                if (!isGenerationType(key) || !value || typeof value !== 'object') return;
                if (typeof value.modelId !== 'string' || !value.modelId.trim()) return;
                next[key] = {
                    modelId: value.modelId.trim(),
                    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
                };
            });
            return next;
        } catch (_err) {
            return {};
        }
    }

    function writeCache(cache) {
        try {
            const hasEntries = Object.keys(cache).some((key) => !!cache[key]);
            if (!hasEntries) {
                window.localStorage.removeItem(CACHE_KEY);
                return;
            }
            window.localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
        } catch (_err) { /* localStorage unavailable — degrade silently */ }
    }

    const store = {
        /**
         * The remembered model for a generation type. The Agent mode used to
         * fall back to the text slot (OpenTu ai-model-selection-storage.ts:
         * 104-110) — that slot is gone together with the plain text type, so
         * the Agent tab keeps its own slot.
         */
        get: function (type) {
            const cache = readCache();
            return cache[type] || null;
        },

        set: function (type, modelId) {
            if (!isGenerationType(type)) return;
            const id = typeof modelId === 'string' ? modelId.trim() : '';
            if (!id) {
                store.clear(type);
                return;
            }
            const cache = readCache();
            cache[type] = { modelId: id, updatedAt: Date.now() };
            writeCache(cache);
        },

        clear: function (type) {
            if (!isGenerationType(type)) return;
            const cache = readCache();
            if (!cache[type]) return;
            delete cache[type];
            writeCache(cache);
        },

        /** Every remembered selection, for diagnostics. */
        all: readCache,
    };

    window.MagpieModelSelection = store;

    /* ── Generation-type preference ──────────────────────────────────── */

    /*
     * OpenTu stores the generation type alongside the selected model in
     * `ai_input_preferences` (ai-generation-preferences-service.ts:564-590).
     * Remembering it keeps the composer on the same tab after a reload.
     */
    function readPreferences() {
        try {
            const raw = window.localStorage.getItem(PREFERENCES_KEY);
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (_err) {
            return {};
        }
    }

    function writePreferences(prefs) {
        try {
            window.localStorage.setItem(PREFERENCES_KEY, JSON.stringify(prefs));
        } catch (_err) { /* localStorage unavailable — degrade silently */ }
    }

    const preferences = {
        getType: function () {
            const type = readPreferences().generationType;
            return isGenerationType(type) ? type : '';
        },

        setType: function (type) {
            if (!isGenerationType(type)) return;
            const prefs = readPreferences();
            prefs.generationType = type;
            writePreferences(prefs);
        },
    };

    /* ── Scoped parameters ───────────────────────────────────────────── */

    /*
     * OpenTu remembers the parameters per generation type AND per model
     * (`scopedPreferences`, ai-generation-preferences-service.ts:806-847):
     *
     *   scopedPreferences[generationType][modelId] = { paramId: value }
     *
     * Magpie's model id already carries the channel, so it doubles as OpenTu's
     * `selectionKey` and the map needs only one level of nesting.
     */
    function getScopedParams(type, modelId) {
        if (!isGenerationType(type) || !modelId) return null;
        const scoped = readPreferences().scopedPreferences;
        if (!scoped || typeof scoped !== 'object') return null;
        const byType = scoped[type];
        if (!byType || typeof byType !== 'object') return null;
        const params = byType[modelId];
        if (!params || typeof params !== 'object') return null;
        const next = {};
        Object.keys(params).forEach((key) => {
            const value = params[key];
            if (typeof value === 'string') next[key] = value;
        });
        return next;
    }

    function setScopedParams(type, modelId, params) {
        if (!isGenerationType(type) || !modelId) return;
        const prefs = readPreferences();
        const scoped = prefs.scopedPreferences && typeof prefs.scopedPreferences === 'object'
            ? prefs.scopedPreferences : {};
        const byType = scoped[type] && typeof scoped[type] === 'object' ? scoped[type] : {};
        const next = {};
        Object.keys(params || {}).forEach((key) => {
            const value = params[key];
            if (typeof value === 'string' && value !== '') next[key] = value;
        });
        byType[modelId] = next;
        scoped[type] = byType;
        prefs.scopedPreferences = scoped;
        writePreferences(prefs);
    }

    window.MagpieModelSelection = store;
    window.MagpieModelSelection.preferences = preferences;
    window.MagpieModelSelection.getScopedParams = getScopedParams;
    window.MagpieModelSelection.setScopedParams = setScopedParams;

    /* ── 画布生成数量（独立持久化，OpenTu #355）──────────────────────── */

    function readStoredValue(key) {
        try {
            const raw = window.localStorage.getItem(key);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && 'value' in parsed) return parsed.value;
            return parsed;
        } catch (_err) { return null; }
    }

    function writeStoredValue(key, value) {
        try {
            window.localStorage.setItem(key, JSON.stringify({ value: value, updatedAt: Date.now() }));
        } catch (_err) { /* 存储不可用 — 尽力而为 */ }
    }

    function getCanvasGenerationCount() {
        const count = readStoredValue(CANVAS_GENERATION_COUNT_KEY);
        return CANVAS_COUNT_OPTIONS.indexOf(count) >= 0 ? count : 1;
    }

    function saveCanvasGenerationCount(count) {
        if (CANVAS_COUNT_OPTIONS.indexOf(count) >= 0) {
            writeStoredValue(CANVAS_GENERATION_COUNT_KEY, count);
        }
    }

    window.MagpieModelSelection.getCanvasGenerationCount = getCanvasGenerationCount;
    window.MagpieModelSelection.saveCanvasGenerationCount = saveCanvasGenerationCount;
    window.MagpieModelSelection.CANVAS_GENERATION_COUNT_KEY = CANVAS_GENERATION_COUNT_KEY;
    window.MagpieModelSelection.CANVAS_COUNT_OPTIONS = CANVAS_COUNT_OPTIONS;
})(window);
