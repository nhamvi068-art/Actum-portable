/* ═══════════════════════════════════════════════════════════════════
   Magpie — AI Input Bar
   Direct port of the OpenTu 1.1.29 composer.

     • AIInputComposerShell.tsx  → .ai-input-bar__container (column-reverse)
     • KeyboardDropdown.tsx      → portalled dropdown primitive below
     • ModelDropdown.tsx         → .model-dropdown (capability grouping)
     • GenerationTypeDropdown    → .generation-type-dropdown
     • ParametersDropdown.tsx    → .parameters-dropdown (size / quality)
     • SizeDropdown.tsx          → .size-dropdown
     • CountDropdown.tsx         → .count-dropdown
     • PromptSuggestionPanel     → .prompt-suggestion-panel
     • use-config-store.ts       → resolveModelRequestConfig (credential gate)

   OpenTu renders the bar over a canvas; Magpie renders it over the gallery
   grid. Everything else — the model list, capability grouping and the
   "credential gate" (a model is only usable once its provider has a key) —
   is unchanged.

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    /* ── Icons (lucide-equivalent paths, OpenTu uses lucide-react) ──── */

    // Paths copied verbatim from lucide-static v0.562.0, the version
    // OpenTu pins (package.json: "lucide-react": "^0.562.0"). Inner markup is
    // preserved exactly — <rect>, <circle>, <line> etc. — so they are inlined
    // rather than reduced to <path> data.

    const ICONS = {
        image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
        video: '<path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
        audio: '<path d="M9 18V5l12-2v13"/><path d="m9 9 12-2"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
        text: '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
        agent: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
        send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>',
        chevron: '<path d="m6 9 6 6 6-6"/>',
        sparkles: '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/><path d="M20 2v4"/><path d="M22 4h-4"/><circle cx="4" cy="20" r="2"/>',
        check: '<path d="M20 6 9 17l-5-5"/>',
        // OpenTu ParametersDropdown header / advanced toggle / seed dice.
        settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
        sliders: '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="1" x2="7" y1="14" y2="14"/><line x1="9" x2="15" y1="8" y2="8"/><line x1="17" x2="23" y1="16" y2="16"/>',
        dice: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91 0z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
        // OpenTu's own ImageUploadIcon (icons.tsx:809-827) — an image with a
        // plus sign, not lucide's "upload arrow". The markup is copied
        // verbatim (including stroke-width 1.5) so the button reads the same.
        upload: '<path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7"/><line x1="16" y1="5" x2="22" y2="5"/><line x1="19" y1="2" x2="19" y2="8"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
        atSign: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>',
        history: '<path d="M3 3v6h6"/><path d="M3.5 13a9 9 0 1 0 2.6-6.4L3 9"/><path d="M12 7v5l4 2"/>',
        maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/><path d="M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
        minimize: '<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M16 3v3a2 2 0 0 0 2 2h3"/><path d="M8 21v-3a2 2 0 0 0-2-2H3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>',
        // Used by the model dropdown panel (OpenTu ModelDropdown.tsx:34-40).
        search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
        close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
        // OpenTu PromptHistoryPopover trigger + PromptListItem actions.
        more: '<circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/><circle cx="5" cy="12" r="1.5"/>',
        // Lucide "X" — the reference-image remove button (OpenTu uses
        // <X size={12} /> in SelectedContentPreview.tsx:262).
        x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
        pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
        pinOff: '<path d="M12 17v5"/><path d="M15 9.34V6h1a2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/>',
        plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
        // Lucide "RefreshCw" — the "replace this reference" action on the
        // inline chip and on the attached-picture tile.
        refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
        // Lucide "Copy" / "Trash2" / "CornerDownLeft" — the row actions and
        // the footer hint of the 我的提示词 popover.
        copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
        trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
        cornerDownLeft: '<path d="M20 4v7a4 4 0 0 1-4 4H4"/><path d="m9 10-5 5 5 5"/>',
        // Lucide "Heart" — the 「我的收藏」marker on a prompt. The filled
        // variant is drawn with CSS (fill), so one path serves both states.
        heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
    };

    /**
     * Renders one of the inlined icons.
     *
     * `strokeWidth` is not always 2: OpenTu's own icons (ImageUploadIcon,
     * MediaLibraryIcon) are drawn with a 1.5 stroke, while the lucide icons
     * use 2 (icons.tsx:809-827, 898-915). The default stays 2 so every
     * lucide-derived icon is unaffected.
     */
    function svg(name, size, strokeWidth) {
        const px = size || 14;
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="' + (strokeWidth || 2) + '" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (ICONS[name] || '') + '</svg>';
    }

    /* ── State ───────────────────────────────────────────────────────── */

    function loadCanvasGenerationCount() {
        const store = window.MagpieModelSelection;
        if (store && typeof store.getCanvasGenerationCount === 'function') {
            try { return store.getCanvasGenerationCount(); } catch (_err) { return 1; }
        }
        try {
            const raw = window.localStorage.getItem('aitu_canvas_generation_count');
            if (!raw) return 1;
            const parsed = JSON.parse(raw);
            const v = parsed && typeof parsed === 'object' && 'value' in parsed ? parsed.value : parsed;
            return [1, 2, 3, 4, 5, 10, 20].indexOf(v) >= 0 ? v : 1;
        } catch (_err) { return 1; }
    }

    function saveCanvasGenerationCount(count) {
        const store = window.MagpieModelSelection;
        if (store && typeof store.saveCanvasGenerationCount === 'function') {
            try { store.saveCanvasGenerationCount(count); } catch (_err) { /* ignore */ }
        }
    }

    const STATE = {
        prompt: '',
        type: 'image',          // image
        model: '',
        size: '1:1',             // aspect ratio (legacy; mirrors params.size)
        count: loadCanvasGenerationCount(),
        quality: 'auto',
        // OpenTu ParametersDropdown keeps a single `selectedParams` map
        // (paramId -> value) rather than one state field per parameter, so
        // adding a model never needs new plumbing. `size`/`quality` above are
        // kept in sync with `params` for the existing request payload.
        params: {},
        advancedOpen: false,
        sending: false,
        expanded: false,         // composer grows to 4 rows
        longText: false,         // manual expand (long-text mode)
        canExpand: false,        // content is tall enough to offer the toggle
        /* 「清空输入内容」之后：输入框回到最开始的单行状态，哪怕光标还留在
           里面。打字（input）后自动失效，输入栏又按聚焦展开。 */
        justCleared: false,
        focused: false,
        // Reference images, in OpenTu's `SelectedContent` shape
        // (AIInputBar.tsx:727-737): {type, url, name, width, height}.
        //
        // `url` is the *preview* source the chip renders, `value` is the
        // payload the task queue resolves:
        //   kind:'id'  → value = gallery id, url = /api/thumb/<id>
        //   kind:'url' → value = data URL,     url = the same data URL
        //
        // OpenTu keeps a single base64 `url` for both; Magpie keeps the
        // gallery id so the reference survives without bloating the task row
        // with a second copy of the file.
        //
        // The list is *sparse*: it is a list of **slots**, and a slot that
        // holds no picture is `null`. The index of a picture in this array
        // is its slot number, and the slot number is the number the prompt
        // refers to it by — "图一" is slot 0, "图二" is slot 1.
        //
        // Removing a picture therefore empties its slot instead of
        // closing the gap: the picture behind it keeps its number, and the
        // text of the prompt is not touched at all. The "图一" the user
        // wrote stays "图一", it just stops having a thumbnail behind it
        // until a picture is attached to that slot again.
        refs: [],
        // The `@` menu: `open` is whether it is visible, `query` is what
        // the user typed after the `@`, `index` is the highlighted
        // picture.
        refMenu: { open: false, query: '', index: -1 },
        styleMenu: { open: false, query: '', index: -1 },
        styles: [], stylesLoadedAt: 0,
        // 已通过 @风格 或风格卡登记的风格（不占图槽，发送时独立提交）
        attachedStyles: [],
        // True while an IME composition is in flight. The `input` event
        // does not carry `isComposing` (that lives on KeyboardEvent), so
        // the flag is set from `keydown` instead.
        composing: false,
        // True when the text that just arrived came from the clipboard.
        //
        // A paste and a keystroke produce the same `input` event, but they
        // mean different things for the reference markers:
        //   - typing `@图1` opens the reference menu, and the `图1` is the
        //     *query* of that menu — it must not be rewritten,
        //   - pasting `@图1` puts the text into the prompt as prose, and it
        //     has to become a reference like any other.
        //
        // The flag is set by the `paste` listener, before the browser
        // inserts the text, and cleared by the `input` handler that
        // follows it — so it only ever covers the one `input` event the
        // paste produced.
        //
        // `inputType` already tells a plain paste (`insertFromPaste`)
        // apart from a keystroke, but a paste that went through an IME
        // arrives as `insertCompositionText` — indistinguishable from
        // ordinary Chinese typing. The flag is what covers that case.
        pasted: false,
        suggestionVisible: false,
        suggestionIndex: -1,
        history: [],
        pinned: [],             // pinned prompts (OpenTu promptStorageService.isPinned)
        promptPopoverOpen: false,
        // 「我的提示词」面板的当前分组：历史提示词 / 我的收藏。
        promptTab: 'history',   // 'history' | 'favorite'
        // The search box of the 我的提示词 panel.
        promptSearch: '',
        // Whether the search box still has the focus — the panel is rebuilt
        // from scratch, so the focus has to be restored afterwards.
        _promptSearchFocused: false,
        _promptSearchCaret: 0,
        options: [],
        allOptions: [],
        // The model the current `params` belong to. When the model changes the
        // parameters are reloaded for it (OpenTu's scoped preferences).
        paramsModel: '',
        // Explicit preview-edit session: the source image id this composer
        // 每一次发送的归属上下文。gallery.js 只在用户真正进入某张图的
        // 预览编辑会话时把它设成 preview；单纯把图片加入参考、拖拽、
        // 提示词预设或关闭预览都不会改它。发送后只会清掉这一次会话。
        // surface 是任务路由的唯一权威字段；旧任务仍靠 previewEdit +
        // sourceImageId 兼容。
        generationContext: null,
    };

    function setPreviewEditSource(sourceId, stageId) {
        const source = Number(sourceId || 0) || 0;
        if (!source) {
            STATE.generationContext = null;
            STATE.previewEditSourceId = 0;
            return;
        }
        const stage = Number(stageId || 0) || source;
        STATE.generationContext = {
            surface: 'preview',
            previewSourceImageId: source,
            previewStageImageId: stage,
            originImageId: source,
        };
        // 旧任务/旧 UI 仍读这个字段；新任务的路由以 generationContext 为准。
        STATE.previewEditSourceId = source;
    }

    function clearPreviewEditSource() {
        STATE.generationContext = null;
        STATE.previewEditSourceId = 0;
    }

    function activeGenerationContext() {
        if (STATE.generationContext && STATE.generationContext.surface === 'preview') {
            return Object.assign({}, STATE.generationContext);
        }
        return {
            surface: 'gallery',
            previewSourceImageId: 0,
            previewStageImageId: 0,
            originImageId: 0,
        };
    }

    /**
     * OpenTu `getCompatibleParams` (model-config.ts:3471-3551) drives the whole
     * menu: every section, control and default comes from the catalogue, so a
     * new model needs no UI work. Returns [] for models the catalogue lists
     * without dedicated parameters — the trigger then hides itself.
     */
    function modelConfig() {
        return window.MagpieModelConfig || null;
    }

    function currentModelId() {
        const decoded = (apiConfig() && apiConfig().decodeChannelModel)
            ? apiConfig().decodeChannelModel(STATE.model) : null;
        return (decoded && decoded.model) || STATE.model || '';
    }

    function compatibleParams() {
        // 参数列表只有**一份**实现（``generation-picker.js``）—— 它负责
        // 把「渠道 id::型号名」拆成纯型号 id 再去型号目录里查。
        // 输入栏和批量画布因此拿到的是同一份参数表。
        const picker = window.MagpieGenerationPicker;
        if (picker && typeof picker.compatibleParams === 'function') {
            return picker.compatibleParams(STATE.model) || [];
        }
        const cfg = modelConfig();
        if (!cfg) return [];
        const id = currentModelId();
        if (!id) return [];
        try {
            return cfg.getCompatibleParams(id) || [];
        } catch (err) {
            return [];
        }
    }

    /** Seed the map with each param's defaultValue the first time we see it. */
    function ensureParamDefaults() {
        compatibleParams().forEach((param) => {
            if (STATE.params[param.id] === undefined && param.defaultValue !== undefined) {
                STATE.params[param.id] = param.defaultValue;
            }
        });
    }

    /** Mirror the catalogue's size/quality into the legacy fields. */
    function syncLegacyParamFields() {
        const size = STATE.params.size;
        if (size) STATE.size = size;
        const quality = STATE.params.quality;
        if (quality) STATE.quality = quality;
    }

const ROUTE_METADATA_KEYS = new Set([
    'previewEdit',
    'sourceImageId',
    'rootSourceImageId',
    'stageImageId',
    'local_edit',
    'generationContext',
]);

function isRouteMetadataKey(key) {
    return ROUTE_METADATA_KEYS.has(key);
}

function withoutRouteMetadata(params) {
    const cleaned = {};
    Object.keys(params || {}).forEach((key) => {
        if (!isRouteMetadataKey(key)) cleaned[key] = params[key];
    });
    return cleaned;
}

/**
 * Remember the parameters for the current model
 * (OpenTu `saveScopedAIInputModelParams`,
 * ai-generation-preferences-service.ts:822-847).
 */
function persistParams() {
        const store = modelSelectionStore();
        if (!store || typeof store.setScopedParams !== 'function') return;
        const model = STATE.model;
        if (!model) return;
        try {
            // OpenTu normalises the GPT Image 2.5 parameters before they are
            // persisted (ai-generation-preferences-service.ts:212).
            const modelConfigApi = window.MagpieModelConfig;
            const params = modelConfigApi
                && typeof modelConfigApi.normalizeGPTImage25ResolutionParams === 'function'
                ? modelConfigApi.normalizeGPTImage25ResolutionParams(model, STATE.params)
                : STATE.params;
            store.setScopedParams(STATE.type, model, withoutRouteMetadata(params));
        } catch (_err) { /* storage unavailable — best effort */ }
    }

    /**
     * Restore the parameters the user last used for this model, then fill in
     * the catalogue defaults for anything still missing
     * (OpenTu `loadScopedAIInputModelParams`,
     * ai-generation-preferences-service.ts:806-820).
     */
    function restoreParams() {
        const store = modelSelectionStore();
        if (!store || typeof store.getScopedParams !== 'function') return;
        const model = STATE.model;
        if (!model) return;
        let scoped = null;
        try {
            scoped = store.getScopedParams(STATE.type, model);
        } catch (_err) {
            scoped = null;
        }
        STATE.params = withoutRouteMetadata(Object.assign({}, scoped || {}));
        STATE.paramsModel = model;
        // The stored parameters may predate the normalisation (OpenTu
        // ``loadScopedAIInputModelParams``).
        const modelConfigApi = window.MagpieModelConfig;
        if (modelConfigApi && typeof modelConfigApi.normalizeGPTImage25ResolutionParams === 'function') {
            STATE.params = modelConfigApi.normalizeGPTImage25ResolutionParams(
                model, STATE.params);
        }
        ensureParamDefaults();
    }

    /**
     * Keep the parameters in step with the active model: when the model
     * changes, load the values remembered for it.
     */
    function syncParamsWithModel() {
        if (!STATE.model) return;
        if (STATE.paramsModel === STATE.model) return;
        restoreParams();
    }

    /**
     * Apply one parameter value.
     *
     * The menu itself lives in ``generation-picker.js``; it calls this and
     * then closes / repaints on its own (OpenTu closes the menu after an enum
     * pick but keeps it open while typing in a field or rolling a seed —
     * ParametersDropdown.tsx:302-315).
     */
    function applyParam(paramId, value) {
        STATE.params[paramId] = value;
        syncLegacyParamFields();
        // OpenTu ``normalizeGPTImage25ResolutionParams``
        // (image-size-quality-resolver.ts:310-324): once the extended GPT
        // Image 2.5 models pick a resolution tier, the size becomes a ratio
        // again — a stale pixel size would pin the output to the dimensions
        // of the previous tier.
        const modelConfigApi = window.MagpieModelConfig;
        if (modelConfigApi && typeof modelConfigApi.normalizeGPTImage25ResolutionParams === 'function') {
            STATE.params = modelConfigApi.normalizeGPTImage25ResolutionParams(
                STATE.model, STATE.params);
        }
        persistParams();
    }

    // The 生成类型 menu only offers 图片 and Agent — the video / audio / text
    // entries were dropped. The tables stay the single source of truth for
    // the labels and the icons the trigger and the dropdown render.
    const TYPE_LABELS = {
        image: '图片', agent: 'Agent',
    };
    const TYPE_ICONS = {
        image: 'image', agent: 'agent',
    };

    // OpenTu's fixed size/quality lists (SizeDropdown.tsx) are gone: the 参数
    // menu now reads per-model options from MagpieModelConfig.getCompatibleParams,
    // so these presets would only shadow the catalogue. The 数量 list lives in
    // ``generation-picker.js`` now (the batch canvas uses the same one).

    const STORAGE_HISTORY = 'magpie.aib.history';
    const STORAGE_PINNED = 'magpie.aib.pinned';
    const PROMPT_HISTORY_LIMIT = 24;

    /* ── DOM helpers ─────────────────────────────────────────────────── */

    function el(id) { return document.getElementById(id); }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function toast(message, kind) {
        if (window.MagpieApiConfig && typeof window.MagpieApiConfig.showToast === 'function') {
            window.MagpieApiConfig.showToast(message, kind);
            return;
        }
        if (typeof window.showToast === 'function') window.showToast(message);
    }

    function apiConfig() { return window.MagpieApiConfig || null; }
    function taskQueue() { return window.MagpieTaskQueue || null; }

    /* ── HoverTip ────────────────────────────────────────────────────── */

    const tip = {
        node: null,
        ensure() {
            if (this.node) return this.node;
            const div = document.createElement('div');
            div.className = 'aib-tip';
            document.body.appendChild(div);
            this.node = div;
            return div;
        },
        show(target, text) {
            const node = this.ensure();
            node.textContent = text;
            node.classList.add('aib-tip--show');
            const rect = target.getBoundingClientRect();
            // Measure first, then place above the trigger, clamped to viewport.
            node.style.left = '0px';
            node.style.top = '0px';
            const w = node.offsetWidth;
            const h = node.offsetHeight;
            let left = rect.left + rect.width / 2 - w / 2;
            left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
            let top = rect.top - h - 8;
            if (top < 8) top = rect.bottom + 8;
            node.style.left = left + 'px';
            node.style.top = top + 'px';
        },
        hide() {
            if (this.node) this.node.classList.remove('aib-tip--show');
        },
    };

    function bindTip(node, text) {
        if (!node) return;
        node.addEventListener('mouseenter', () => tip.show(node, text));
        node.addEventListener('mouseleave', () => tip.hide());
        node.addEventListener('mousedown', () => tip.hide());
    }

    /* ── KeyboardDropdown (portalled) ────────────────────────────────── */

    // The dropdown primitive itself lives in `generation-picker.js` — the
    // batch canvas opens the very same menus, so there is ONE implementation
    // and at most ONE dropdown open at a time.
    const dd = (window.MagpieGenerationPicker && window.MagpieGenerationPicker.dd) || null;

    /* ── Model resolution (OpenTu resolveModelRequestConfig) ──────────── */

    function capabilityForType(type) {
        // The Agent mode drives a text model; 图片 maps 1:1.
        return type === 'agent' ? 'text' : 'image';
    }

    function refreshOptions() {
        const config = apiConfig();
        if (!config) return;
        const all = config.getModelOptions() || [];
        STATE.allOptions = all;
        // The catalogue has arrived — now the remembered generation type can
        // be validated. A type without any model falls back to the default.
        if (all.length && !hasType(STATE.type)) {
            STATE.type = 'image';
            STATE.paramsModel = '';
        }
        const capability = capabilityForType(STATE.type);
        STATE.options = all.filter((opt) => !opt.capability || opt.capability === capability);

        const current = STATE.model;
        if (current && STATE.options.some((opt) => opt.value === current)) {
            // The model is unchanged, but the parameters may still belong to a
            // previous model (e.g. right after a boot restore).
            syncParamsWithModel();
            return;
        }

        // OpenTu `resolvePreferredModelSelection` (AIInputBar.tsx:1870-1911)
        // resolves the model in this order:
        //   1. the persisted pick for this generation type
        //   2. the configured preference (Magpie's stand-in for OpenTu's route)
        //   3. the server's active model
        //   4. the first model of the type
        const persisted = resolvePersistedModel(STATE.type);
        if (persisted) {
            STATE.model = persisted;
            restoreParams();
            return;
        }

        const preferences = ((config.state || {}).config || {}).preferences || {};
        const preferred = preferences[capability + 'Model'];
        if (preferred && STATE.options.some((opt) => opt.value === preferred)) {
            STATE.model = preferred;
            restoreParams();
            return;
        }
        if (current && config.getActiveModel && config.getActiveModel() === current) return;
        STATE.model = STATE.options.length ? STATE.options[0].value : '';
        restoreParams();
    }

    /**
     * The model the user last picked for this generation type
     * (OpenTu `resolvePersistedModelSelection`, AIInputBar.tsx:1844-1868).
     * A stale entry — one whose model no longer exists — is dropped.
     *
     * The slot is keyed by the generation type (图片 / Agent), matching the
     * key `persistModelSelection` writes.
     */
    function resolvePersistedModel(type) {
        const store = modelSelectionStore();
        if (!store) return '';
        const persisted = store.get(type);
        if (!persisted || !persisted.modelId) return '';
        // The catalogue has not loaded yet, so the model list is empty and
        // every entry would look stale. Keep the record and re-check it once
        // the providers arrive instead of dropping the user's choice.
        if (!STATE.allOptions || !STATE.allOptions.length) return '';
        if (STATE.options.some((opt) => opt.value === persisted.modelId)) {
            return persisted.modelId;
        }
        // The remembered model is gone — forget it so the next pick starts
        // from a clean slate.
        try {
            store.clear(type);
        } catch (_err) { /* ignore */ }
        return '';
    }

    /** Only offer a type when at least one configured model supports it. */
    function hasType(type) {
        const all = STATE.allOptions || [];
        return all.some((opt) => (opt.capability || 'text') === capabilityForType(type));
    }

    /** The credential gate: usable only when the provider has URL + key. */
    function isModelReady() {
        const config = apiConfig();
        if (!config || !STATE.model) return false;
        return config.isModelReady(STATE.model);
    }

    function currentProvider() {
        const config = apiConfig();
        if (!config) return null;
        return config.providerForModel(STATE.model);
    }

    function selectedOption() {
        return STATE.options.find((opt) => opt.value === STATE.model) || null;
    }

    /* ── Vendor / short-code helpers (OpenTu ModelDropdown) ────────────── */

    function vendorBrand() { return window.MagpieModelVendorBrand || null; }

    function modelNameOf(value) {
        const config = apiConfig();
        if (config && config.modelOptionName) return config.modelOptionName(value);
        const text = String(value || '');
        const index = text.indexOf('::');
        return index < 0 ? text : text.slice(index + 2);
    }

    /**
     * The RAW keyword-derived vendor key.
     *
     * The collapsed key (the dropdown's column grouping) is for the model
     * board; the reference-hint wording is matched against the raw key,
     * because that is the vocabulary `reference_hints.py` understands
     * (bytedance / zhipu / qwen / wan / baidu / minimax).
     */
    function rawVendorOf(value) {
        const config = apiConfig();
        if (!config || !config.modelVendor) return 'other';
        return config.modelVendor(modelNameOf(value));
    }

    function canSend() {
        return isModelReady() && !STATE.sending && (STATE.prompt || '').trim().length > 0;
    }

    /* ── Prompt history ──────────────────────────────────────────────── */

    /**
     * Repaint everything that shows a prompt list.
     *
     * The composer keeps three of them: the 历史提示词 / 我的收藏
     * popover, the ghost completion (which reads the favorites) and the
     * suggestion panel that pops up under the input. All three read the
     * same store, so all three have to be refreshed together — otherwise
     * the popover would show a new prompt while the ghost completion
     * still remembers the old favorites.
     *
     * The popover is repainted in place (its own layer) so the search
     * box keeps its focus and caret; the bar itself is *not* re-rendered
     * here, because a full render would take the caret away from the
     * user while they are typing.
     */
    function repaintPromptViews() {
        loadHistory();
        loadPinned();
        if (STATE.promptPopoverOpen) {
            renderPromptPopoverLayer();
        }
        refreshGhost();
        if (STATE.suggestionVisible) {
            refreshSuggestions();
        }
    }

    /**
     * Listen to the prompt store's change events.
     *
     * The prompts are shared state: the composer, the 「我的提示词」
     * window and the server all write to the same store. Before this
     * subscription the composer only ever repainted when *it* was the one
     * writing, so a prompt edited in the other window stayed invisible
     * until the page was reloaded.
     */
    function subscribePromptChanges() {
        const store = promptStore();
        if (!store) return;
        if (STATE._promptChangesSubscribed) return;
        STATE._promptChangesSubscribed = true;

        if (typeof store.onChange === 'function') {
            store.onChange(() => repaintPromptViews());
            return;
        }
        // A store without `onChange` (an older build) still dispatches the
        // DOM event, so listen for that instead.
        const eventName = store.CHANGE_EVENT || 'magpie:prompts-changed';
        document.addEventListener(eventName, () => repaintPromptViews());
    }

    function loadHistory() {
        const store = promptStore();
        if (store) {
            STATE.history = store.list(STATE.type).map((record) => record.content);
            return;
        }
        try {
            const raw = window.localStorage.getItem(STORAGE_HISTORY);
            STATE.history = raw ? (JSON.parse(raw) || []) : [];
        } catch (_err) {
            STATE.history = [];
        }
        if (!Array.isArray(STATE.history)) STATE.history = [];
    }

    function saveHistory(prompt) {
        const text = String(prompt || '').trim();
        if (!text) return;
        const store = promptStore();
        if (store) {
            // The write goes to the server — the library is the source of
            // truth — so the list is refreshed once the write comes back.
            store.add(text, STATE.type).then(() => {
                STATE.history = store.list(STATE.type).map((record) => record.content);
            });
            return;
        }
        const next = [text].concat(
            STATE.history.filter((item) => item && item !== text)
        ).slice(0, 24);
        STATE.history = next;
        try {
            window.localStorage.setItem(STORAGE_HISTORY, JSON.stringify(next));
        } catch (_err) { /* quota / private mode — history is best-effort */ }
    }

    function removeHistory(text) {
        const store = promptStore();
        if (store) {
            store.all().forEach((record) => {
                if (record.content === text) store.remove(record.id);
            });
            STATE.history = store.list(STATE.type).map((record) => record.content);
            return;
        }
        STATE.history = STATE.history.filter((item) => item !== text);
        try {
            window.localStorage.setItem(STORAGE_HISTORY, JSON.stringify(STATE.history));
        } catch (_err) { /* ignore */ }
    }

    /* ── Pinned prompts (OpenTu promptStorageService.isPinned / pinPrompt) ── */

    function promptStore() {
        return window.MagpiePromptStore || null;
    }

    function loadPinned() {
        const store = promptStore();
        if (store) {
            STATE.pinned = store.all()
                .filter((record) => record.pinned)
                .map((record) => record.content);
            return;
        }
        try {
            const raw = window.localStorage.getItem(STORAGE_PINNED);
            STATE.pinned = raw ? (JSON.parse(raw) || []) : [];
        } catch (_err) {
            STATE.pinned = [];
        }
        if (!Array.isArray(STATE.pinned)) STATE.pinned = [];
    }

    function savePinned() {
        // With the record store active it owns the pinned state; writing the
        // legacy key would resurrect prompts the user already deleted.
        if (promptStore()) {
            loadPinned();
            return;
        }
        try {
            window.localStorage.setItem(STORAGE_PINNED, JSON.stringify(STATE.pinned));
        } catch (_err) { /* ignore */ }
    }

    function isPinned(text) {
        return STATE.pinned.indexOf(text) >= 0;
    }

    function togglePinned(text) {
        const store = promptStore();
        if (store) {
            const record = store.findByContent(text);
            if (record) {
                store.togglePin(record.id);
            } else {
                store.add(text, STATE.type, { pinned: true });
            }
            loadPinned();
            return;
        }
        if (isPinned(text)) {
            STATE.pinned = STATE.pinned.filter((item) => item !== text);
        } else {
            STATE.pinned = [text].concat(STATE.pinned.filter((item) => item !== text));
        }
        savePinned();
    }

    /* ── Rendering ───────────────────────────────────────────────────── */

    function render() {
        const host = el('aibBar');
        if (!host) return;
        refreshOptions();

        const ready = isModelReady();
        const selected = selectedOption();
        const expanded = shouldKeepExpanded();
        const placeholder = ready ? placeholderFor() : '先在「设置 → API 配置」中补全地址与密钥';
        const sendActive = canSend();

        // The bar is rebuilt from scratch, which would blur the textarea and
        // lose the caret. React keeps the DOM node alive, so we restore the
        // focus and the selection afterwards (AIInputBar keeps the same node).
        const active = document.activeElement;
        const wasPromptFocused = active && active.id === 'aibPrompt';
        const caret = wasPromptFocused ? active.selectionStart : null;

        // Keep the existing textarea node: recreating it would drop the focus
        // and the IME composition state while the user is typing. React keeps
        // the same DOM node for the same reason.
        const previousTextarea = el('aibPrompt');
        /* The size the prompt had *before* this render. The render is what
           flips the composer between collapsed / expanded, so this is the
           height the box has to animate *from*. */
        const heightBeforeRender = previousTextarea
            ? previousTextarea.getBoundingClientRect().height
            : 0;

        // Keep the composer shell node as well. Its `border-radius` is what
        // changes between the collapsed and the expanded state, and CSS can
        // only transition a property on an element that stays in the DOM —
        // a freshly built node jumps straight to its final radius, which is
        // what made the expand/collapse animation look torn apart. React
        // keeps the same node for exactly this reason.
        const previousContainer = host.querySelector('.ai-input-bar__container');

        // Build the new shell off-document first. Writing it straight into
        // `host.innerHTML` would destroy the container node that is already
        // on screen, and a brand-new element renders straight at its final
        // border-radius — the transition would never run.
        const shell = document.createElement('template');
        shell.innerHTML =
            '<div class="ai-input-bar__container ai-input-composer-shell--canvas' +
            (expanded ? ' ai-input-bar__container--expanded ai-input-composer-shell--expanded' : '') +
            (STATE.sending ? ' ai-input-composer-shell--disabled' : '') +
            '">' +

            // ── bottom bar (renders first: column-reverse puts it at the bottom)
            '<div class="ai-input-bar__bottom-bar ai-input-composer-shell__bottom-bar">' +
            '<div class="ai-input-bar__bottom-start ai-input-composer-shell__bottom-start">' +
            renderTools() +
            '</div>' +
            '<div class="ai-input-bar__bottom-controls ai-input-composer-shell__bottom-controls">' +
            renderControls(ready, selected) +
            '</div>' +
            renderSendButton(sendActive) +
            '</div>' +

            // ── input area
            '<div class="ai-input-bar__input-area ai-input-composer-shell__input-area' +
            (expanded ? ' ai-input-bar__input-area--expanded' : '') +
            (STATE.longText ? ' ai-input-bar__input-area--long-text' : '') +
            '">' +
            // The scroll container. It is a separate box from the input area
            // so the popup panels can be its *sibling*: they are positioned
            // above the input, and a scroll container clips everything that
            // overflows it — a panel inside this box would be in the DOM but
            // never painted.
            '<div class="ai-input-bar__input-scroll">' +
            (refCount() ? renderPreview() : '') +
            '<div class="ai-input-bar__prompt-row ai-input-composer-shell__prompt-row">' +
            '<div class="ai-input-bar__rich-input">' +
            // The highlight layer sits *under* the textarea and paints the
            // reference chips over the `[图N]` markers. The textarea keeps
            // the real text (so the caret, the copy/paste and the model all
            // see the plain marker), and the layer is transparent everywhere
            // except on the chips.
            renderRefChips() +
            // The ghost layer — the faint remainder of a favorite prompt
            // that the current input is the beginning of. It sits *under*
            // the textarea (z-index 1) and shows through it, because the
            // textarea's own background is transparent.
            renderGhost() +
            '<textarea class="ai-input-bar__input' +
            (expanded ? ' ai-input-bar__input--focused' : '') +
            (STATE.longText ? ' ai-input-bar__input--long-text' : '') +
            '" id="aibPrompt" rows="' +
            (STATE.longText ? AI_INPUT_LONG_TEXT_ROWS
                : expanded ? AI_INPUT_EXPANDED_ROWS : AI_INPUT_COLLAPSED_ROWS) +
            '" placeholder="' + esc(placeholder) + '"' +
            (ready && !STATE.sending ? '' : ' disabled') + '>' + esc(STATE.prompt) + '</textarea>' +
            '</div>' +
            '</div>' +
            // The scroll container closes here, so the popup panels below are
            // its *siblings*. A scroll container clips everything that
            // overflows it — a panel inside this box would be in the DOM
            // with a correct position and still never painted, so the user
            // would type "@" and see nothing at all.
            '</div>' +
            (STATE.suggestionVisible ? renderSuggestions() : '') +
            renderRefMenu() +
            // The input area closes here, so the corner controls below are
            // a direct child of the *card*.
            '</div>' +
            // The corner controls: the clear button on top, the 我的提示词
            // button right below it.
            //
            // They are a direct child of the *card*, not of the input area,
            // so they pin to the card's own top-right corner — above the
            // reference-image strip — and read as one aligned column.
            renderHistoryTrigger() +
            '</div>';

        // The bar is rebuilt from scratch on every render, so its class list
        // is reset here. The switch classes have to survive that: `--hidden`
        // keeps the bar out of the way while the fullscreen picture preview
        // is open, and `--edit` keeps the edit prompt under the picture. The
        // `--edit` one used to be dropped here — the first click into the
        // input re-rendered the composer, lost the class, and the bar jumped
        // back to the centre of the viewport.
        const keepClasses = [];
        host.classList.forEach((name) => {
            if (name.indexOf('ai-input-bar--') === 0) keepClasses.push(name);
        });
        host.className = 'ai-input-bar';
        keepClasses.forEach((name) => host.classList.add(name));

        // Update the shell in place. The container node itself is never
        // detached from the document: removing and re-inserting it would
        // cancel the running `border-radius` transition, which is exactly
        // the animation that has to stay continuous. React keeps the same
        // node for the same reason.
        const renderedContainer = shell.content.firstElementChild;
        if (previousContainer && renderedContainer) {
            // The expanded flag is the only thing that differs between the
            // two shells, and it lives in the class name — copy it over so
            // the browser animates the change instead of snapping to it.
            previousContainer.className = renderedContainer.className;
            // Move the new content into the preserved shell. The nodes are
            // moved rather than re-parsed from an HTML string, so the
            // preserved textarea keeps its identity, its focus and its IME
            // composition state.
            while (previousContainer.firstChild) {
                previousContainer.removeChild(previousContainer.firstChild);
            }
            while (renderedContainer.firstChild) {
                previousContainer.appendChild(renderedContainer.firstChild);
            }
        } else {
            host.innerHTML = '';
            host.appendChild(renderedContainer);
        }

        // Swap the freshly rendered textarea for the node the user was typing
        // in, so the caret, the focus and any IME composition survive the
        // re-render (React keeps the same DOM node for the same reason).
        // This must happen before bind(), so the listeners land on the node
        // that actually stays in the DOM.
        const renderedTextarea = el('aibPrompt');
        if (previousTextarea && renderedTextarea && previousTextarea !== renderedTextarea) {
            // Move the new attributes onto the preserved node, then swap.
            previousTextarea.className = renderedTextarea.className;
            previousTextarea.setAttribute('rows', renderedTextarea.getAttribute('rows') || '1');
            previousTextarea.setAttribute('placeholder', renderedTextarea.getAttribute('placeholder') || '');
            if (renderedTextarea.hasAttribute('disabled')) previousTextarea.setAttribute('disabled', 'disabled');
            else previousTextarea.removeAttribute('disabled');
            previousTextarea.value = STATE.prompt;
            renderedTextarea.replaceWith(previousTextarea);
        }

        // The composer shell node was preserved above (see the `shell`
        // template), so the radius transition has an element to run on and
        // the expand/collapse animation is continuous instead of snapping.
        bind(host);
        // The prompt popover lives in a floating layer, so it is appended to
        // <body> the way OpenTu's FloatingPortal does.
        renderPromptPopoverLayer();
        // The chips are taller than a line of text, so the line height has to
        // grow with them — otherwise the chip's cover hides the text around
        // it. `refreshRefChips()` does this on its own, but `render()` builds
        // the chip layer from scratch, so the line height has to be synced
        // here as well: without it the composer came up with a 22.5px line
        // under a 38px chip, which pushed the text together and made the
        // box jump as soon as the user typed.
        syncRefLineHeight();
        /* Animate from the height the box had before this render — the
           re-render already applied the expanded class, so measuring now
           would only ever see the final size. */
        autoGrow(heightBeforeRender);

        // The rebuild replaced the trigger buttons, so an open dropdown would
        // lose its anchor. Re-link it to the new node and re-measure.
        if (dd.open && dd.trigger && dd.trigger.id) {
            const nextTrigger = el(dd.trigger.id);
            if (nextTrigger && nextTrigger !== dd.trigger) {
                dd.trigger = nextTrigger;
                nextTrigger.classList.add('aib-dd-trigger--open');
            }
            if (dd.position) dd.position();
        }

        // Restore the focus the rebuild took away.
        if (wasPromptFocused) {
            const next = el('aibPrompt');
            if (next) {
                next.focus();
                if (caret !== null && caret !== undefined) {
                    const pos = Math.min(caret, next.value.length);
                    try { next.setSelectionRange(pos, pos); } catch (_e) { /* noop */ }
                }
            }
        }
    }

    /** Mount the 我的提示词 popover in a body-level layer (OpenTu FloatingPortal). */
    function renderPromptPopoverLayer() {
        // The whole floating host is dropped — the panel inside it is
        // rebuilt from scratch, so a leftover host would pile up in the
        // document.
        //
        // The search box's focus state is captured *before* the old layer
        // goes away: removing a focused node fires its `blur` handler,
        // which would clear the flag and leave the rebuilt search box
        // without its focus — the caret would jump out of the panel while
        // the user is typing in it.
        const hadSearchFocus = STATE._promptSearchFocused;
        const searchCaret = STATE._promptSearchCaret;
        document.querySelectorAll('.prompt-history-popover__floating')
            .forEach((node) => node.remove());
        STATE._promptSearchFocused = hadSearchFocus;
        if (typeof searchCaret === 'number') STATE._promptSearchCaret = searchCaret;
        // The rows the hover card was anchored to are gone — the card
        // would otherwise float over nothing.
        promptHover.hide();
        if (!STATE.promptPopoverOpen) return;
        const host = document.createElement('div');
        host.className = 'prompt-history-popover__floating';
        // The portalled menu must match the live view, not the moment it
        // was created: the same bar is shared by the gallery and the dark
        // lightbox, where its theme can flip while the menu stays open.
        host.classList.toggle('prompt-history-popover--lightbox-dark',
            document.body.classList.contains('lightbox-open'));
        host.innerHTML = renderPromptPopover();
        document.body.appendChild(host);
        positionPromptPopover(host);
        bindPromptPopoverLayer(host);
        restorePromptSearchFocus();
    }

    /**
     * Give the search box its focus back after the panel was rebuilt.
     *
     * The popover is a body-level layer that is rebuilt from scratch on
     * every change, so the focus would otherwise drop on the floor while
     * the user is typing — the caret included.
     */
    function restorePromptSearchFocus() {
        if (!STATE._promptSearchFocused) return;
        const input = el('aibPromptSearch');
        if (!input) return;
        input.focus();
        const caret = STATE._promptSearchCaret;
        if (typeof caret === 'number') {
            try { input.setSelectionRange(caret, caret); } catch (_err) { /* noop */ }
        }
    }

    /* ── The prompt hover card (OpenTu PromptListItem) ───────────────── */

    /**
     * The card that appears to the right of a prompt row while the pointer
     * rests on it.
     *
     * OpenTu's ``PromptListItem`` wraps the row in a ``HoverTip`` with
     * ``placement="right"``. The card carries the *whole* prompt (the row
     * itself only shows a truncated one-liner) and — when the prompt has
     * produced pictures — a small gallery of them.
     *
     *     PromptListItem.tsx:159-238  the row
     *     PromptListItem.tsx:240-295  the card (text + gallery)
     *     PromptListItem.tsx:376-387  the HoverTip that shows it
     *     prompt-utils.ts:189-241     ``createMediaHistorySeeds`` — the
     *                                grouping of the history by prompt
     *
     * The card is portalled into <body> and positioned with ``fixed``, so
     * it is never clipped by the panel (the panel itself is a fixed
     * layer with ``overflow: hidden``). It is a singleton: hovering
     * another row simply re-points it.
     *
     * The pictures are fetched lazily — only once the pointer has rested
     * on the row — and the answer is cached, so hovering back and forth
     * does not ask the server again.
     */
    const promptHover = {
        node: null,
        // The row the card belongs to. The card is re-derived from it, so
        // a row that has been repainted underneath the pointer cannot
        // leave a stale card behind.
        anchor: null,
        // The prompt the card is currently showing.
        content: '',
        // The name of a saved scheme — shown above the wording.
        title: '',
        // The cover of a saved scheme — shown above everything.
        cover: '',
        // The pictures of the prompt, once they have arrived.
        images: null,
        // The request that is in flight, so a second hover does not
        // start a second one.
        token: 0,

        ensure() {
            if (this.node && this.node.isConnected) return this.node;
            // Only the preview is dark; the gallery's hover card stays light.
            const inPreview = document.body.classList.contains('lightbox-open');
            const div = document.createElement('div');
            div.className = 'prompt-hover-card' + (inPreview ? ' prompt-hover-card--lightbox-dark' : '');
            div.setAttribute('aria-hidden', 'true');
            document.body.appendChild(div);
            this.node = div;
            // Clicking a thumbnail opens the picture in the lightbox. The
            // handler lives on the card itself, so it is attached once —
            // the panel is rebuilt often, the card is not.
            div.addEventListener('click', (event) => {
                const thumb = event.target.closest('[data-aib-preview-image]');
                if (!thumb) return;
                event.preventDefault();
                const id = thumb.dataset.aibPreviewImage;
                this.hide();
                if (typeof window.openLightbox === 'function') {
                    window.openLightbox(Number(id));
                }
            });
            return div;
        },

        /**
         * Show the card for a row.
         *
         * @param {string} content the prompt
         * @param {HTMLElement} anchor the row the pointer is on
         * @param {object} extra the scheme's name and cover, if it has them
         */
        show(content, anchor, extra) {
            const text = String(content || '');
            if (!text || !anchor || !anchor.isConnected) {
                this.hide();
                return;
            }
            const info = extra || {};
            const title = String(info.title || '');
            const cover = String(info.cover || '');
            const changed = text !== this.content;
            this.anchor = anchor;
            this.content = text;
            this.title = title;
            this.cover = cover;
            if (changed) {
                // A new prompt: the old pictures do not belong to it.
                this.images = null;
            }
            this.render();
            this.position();
            this.load();
        },

        /**
         * Draw the card.
         *
         * The card is always drawn — the full prompt is the point of it.
         * The gallery is only drawn once the pictures have arrived; until
         * then there is a placeholder, so the card does not jump when the
         * answer lands.
         *
         * A saved scheme leads with its cover and its name — the cover is
         * the stitched thumbnail of the reference images and the result,
         * and the name is what the user called it.
         */
        render() {
            const node = this.ensure();
            const images = this.images;
            let gallery = '';
            if (images && images.length) {
                gallery = '<div class="prompt-hover-card__gallery">' +
                    images.map((image) =>
                        '<button type="button" class="prompt-hover-card__thumb" ' +
                        'data-aib-preview-image="' + image.id + '" ' +
                        'title="' + esc(image.filename || '') + '" ' +
                        'aria-label="查看生成的图片">' +
                        '<img src="/api/thumb/' + encodeURIComponent(image.id) +
                        '?w=200" alt="" loading="lazy" />' +
                        '</button>'
                    ).join('') +
                    '</div>';
            } else if (images) {
                // The answer came back and there is nothing to show.
                gallery = '<div class="prompt-hover-card__empty">' +
                    '这条提示词还没有生成过图片</div>';
            } else {
                gallery = '<div class="prompt-hover-card__loading">加载图片…</div>';
            }

            const cover = this.cover
                ? '<div class="prompt-hover-card__cover">' +
                  '<img src="' + esc(this.cover) + '" alt="" loading="lazy" /></div>'
                : '';
            const title = this.title
                ? '<div class="prompt-hover-card__title">' + esc(this.title) + '</div>'
                : '';

            node.innerHTML =
                cover +
                title +
                '<div class="prompt-hover-card__text">' + esc(this.content) + '</div>' +
                gallery;

            this.syncTheme();
            node.classList.add('prompt-hover-card--visible');
        },

        /**
         * Keep the singleton card's skin aligned with the current view.
         *
         * The card is created once and reused by the gallery and the
         * lightbox. Checking `lightbox-open` only in `ensure()` leaves a
         * card created in the gallery light after the preview opens, so
         * call this whenever a panel binds its rows.
         */
        syncTheme() {
            if (!this.node) return;
            this.node.classList.toggle(
                'prompt-hover-card--lightbox-dark',
                document.body.classList.contains('lightbox-open')
            );
        },

        /**
         * Ask the server which pictures this prompt produced.
         *
         * The answer is cached per prompt, so hovering the same row
         * again does not ask again.
         */
        load() {
            const text = this.content;
            if (!text) return;
            if (promptHoverCache.has(text)) {
                this.images = promptHoverCache.get(text);
                this.render();
                return;
            }
            const token = ++this.token;
            const url = '/api/prompts/previews?prompt=' +
                encodeURIComponent(text) + '&limit=3';
            fetch(url).then((response) => {
                if (!response.ok) throw new Error('HTTP ' + response.status);
                return response.json();
            }).then((payload) => {
                // A newer hover has taken over — this answer is stale.
                if (token !== this.token || text !== this.content) return;
                const images = (payload && payload.images) || [];
                promptHoverCache.set(text, images);
                this.images = images;
                this.render();
                this.position();
            }).catch(() => {
                if (token !== this.token || text !== this.content) return;
                // The server is unreachable — the card still shows the
                // prompt, it just has no gallery.
                this.images = [];
                this.render();
            });
        },

        /**
         * Put the card to the right of the row.
         *
         * The card is flipped to the left of the row when there is not
         * enough room on the right — the same way OpenTu's floating
         * placement flips.
         */
        position() {
            const node = this.ensure();
            const anchor = this.anchor;
            if (!anchor || !anchor.isConnected) {
                this.hide();
                return;
            }
            const rect = anchor.getBoundingClientRect();
            const offset = 12;
            const padding = 8;

            // Measure the card first, so the placement does not depend on
            // the previous one.
            node.style.left = '0px';
            node.style.top = '0px';
            const width = node.offsetWidth;
            const height = node.offsetHeight;

            let left = rect.right + offset;
            if (left + width > window.innerWidth - padding) {
                // Not enough room on the right — flip to the left.
                left = rect.left - width - offset;
            }
            if (left < padding) left = padding;

            // Vertically the card is centred on the row, but it is
            // clamped so it never leaves the viewport.
            let top = rect.top + rect.height / 2 - height / 2;
            top = Math.max(padding, Math.min(top, window.innerHeight - height - padding));

            node.style.left = left + 'px';
            node.style.top = top + 'px';
        },

        hide() {
            this.anchor = null;
            this.content = '';
            this.title = '';
            this.cover = '';
            this.images = null;
            this.token += 1;
            if (!this.node) return;
            this.node.classList.remove('prompt-hover-card--visible');
        },
    };

    /** The pictures of the prompts that have already been looked up. */
    const promptHoverCache = new Map();

    /**
     * Wire the hover card to every row of the 「我的提示词」 panel.
     *
     * The panel is rebuilt from scratch whenever the prompts change, so
     * the handlers are attached again after every rebuild. The rows are
     * found by their ``data-aib-prompt`` attribute.
     *
     * A saved scheme carries its name and its cover on the row — they
     * are what the card leads with.
     */
    function bindPromptHoverCard(panel) {
        if (!panel) return;
        panel.querySelectorAll('.prompt-row').forEach((row) => {
            row.addEventListener('mouseenter', () => {
                promptHover.show(row.dataset.aibPrompt || '', row, {
                    title: row.dataset.aibPromptTitle || '',
                    cover: row.dataset.aibPromptCover || '',
                });
            });
            row.addEventListener('mouseleave', () => {
                // The card is a separate node — the pointer can travel
                // from the row onto the card itself, so the card is
                // hidden a moment later rather than at once.
                window.setTimeout(() => {
                    if (promptHover.anchor === row) promptHover.hide();
                }, 120);
            });
        });

        // The card hides itself when the pointer leaves the row. The
        // thumbnails are handled by the card's own click handler — the
        // card is a singleton, so that handler is attached only once.
    }

    /* ── Reference-image hover preview (OpenTu SelectedContentPreview) ─── */

    /**
     * OpenTu shows a large copy of the reference image while the chip is
     * hovered (SelectedContentPreview.tsx:106-127, 132-187).
     *
     * The preview is portalled into <body> and positioned with `fixed`, so it
     * is never clipped by the composer's own overflow. It is a singleton
     * node: hovering a new chip simply re-points it.
     *
     * OpenTu keeps only `{index, x, y}` in state and *derives* the preview
     * body from `items[hoveredPosition.index]` on every render
     * (SelectedContentPreview.tsx:100-107). That is deliberate: deleting a
     * chip makes the index dangle, so the preview disappears on its own —
     * there is no stale snapshot left behind.
     *
     * We mirror that exactly: this object stores only the hovered index and
     * the anchor element, and `sync()` re-derives the image from the current
     * `STATE.refs`. A dangling index (the chip was removed) hides the preview
     * instead of keeping a stale picture on screen.
     */
    const refPreview = {
        node: null,
        index: -1,
        anchor: null,

        ensure() {
            if (this.node && this.node.isConnected) return this.node;
            const div = document.createElement('div');
            div.className = 'ai-input-bar__content-hover';
            div.setAttribute('aria-hidden', 'true');
            document.body.appendChild(div);
            this.node = div;
            return div;
        },

        show(index, anchor) {
            this.index = index;
            this.anchor = anchor;
            this.sync();
        },

        /**
         * Re-derive the preview from the live ref list.
         *
         * Called on hover, after every render() and after every removal, so
         * the preview can never show an image that is no longer attached.
         */
        sync() {
            const ref = this.index >= 0 ? STATE.refs[this.index] : null;
            // OpenTu: `hoveredContent` is null when `items[index]` is missing
            // (SelectedContentPreview.tsx:101-106) — a deleted chip simply
            // drops the preview.
            if (!ref || !this.anchor || !this.anchor.isConnected) {
                this.hide();
                return;
            }
            const node = this.ensure();
            const src = refLargeUrl(ref);
            if (node.dataset.aibSrc !== src) {
                node.innerHTML = '<img src="' + esc(src) + '" alt="">';
                node.dataset.aibSrc = src;
            }
            node.classList.add('ai-input-bar__content-hover--visible');

            const rect = this.anchor.getBoundingClientRect();
            const centerX = rect.left + rect.width / 2;
            const topY = rect.top - 10;
            node.style.left = centerX + 'px';
            node.style.top = topY + 'px';
        },

        hide() {
            this.index = -1;
            this.anchor = null;
            if (!this.node) return;
            this.node.classList.remove('ai-input-bar__content-hover--visible');
        },
    };

    /**
     * Wire the hover behaviour of every reference chip.
     *
     * OpenTu binds `onMouseEnter` / `onMouseLeave` on each item
     * (SelectedContentPreview.tsx:198-200). Because React re-renders the
     * list, the same handlers are re-attached after a removal — which is why
     * the preview is derived from the array rather than snapshotted.
     */
    function bindRefPreview(host) {
        host.querySelectorAll('[data-aib-ref-index]').forEach((cell) => {
            const index = Number(cell.dataset.aibRefIndex);
            cell.addEventListener('mouseenter', () => refPreview.show(index, cell));
            cell.addEventListener('mouseleave', () => refPreview.hide());
        });
        // The chips were just re-rendered, so the anchor we were pointing at
        // may be gone. Re-derive instead of leaving a stale preview behind.
        refPreview.sync();
    }

    /** OpenTu's floating placement: top-end, 8px offset, flipped if it overflows. */
    function positionPromptPopover(layer) {
        const trigger = el('aibHistoryBtn');
        const panel = layer.querySelector('.prompt-history-popover__panel-wrapper');
        if (!trigger || !panel) return;
        // The layer must already be positioned, otherwise the panel is
        // measured against the document flow instead of the viewport.
        layer.style.position = 'fixed';
        layer.style.left = '0px';
        layer.style.top = '0px';
        layer.style.zIndex = '950';
        layer.style.pointerEvents = 'none';
        panel.style.pointerEvents = 'auto';

        const rect = trigger.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        const offset = 8;
        const padding = 8;

        let top = rect.top - panelRect.height - offset;
        if (top < padding) top = rect.bottom + offset;
        let left = rect.right - panelRect.width;
        if (left + panelRect.width > window.innerWidth - padding) {
            left = window.innerWidth - padding - panelRect.width;
        }
        if (left < padding) left = padding;
        layer.style.left = left + 'px';
        layer.style.top = top + 'px';
    }

    /** Interactions inside the floating panel (select / copy / delete). */
    function bindPromptPopoverLayer(layer) {
        const panel = el('aibPromptPopover');
        if (!panel) return;
        // The hover card of a prompt row (OpenTu PromptListItem). It is
        // wired here, because the panel is rebuilt from scratch on every
        // change — the handlers have to be attached again each time.
        bindPromptHoverCard(panel);
        panel.addEventListener('mouseenter', () => {
            if (STATE._popoverLeaveTimer) {
                window.clearTimeout(STATE._popoverLeaveTimer);
                STATE._popoverLeaveTimer = null;
            }
        });
        panel.addEventListener('mouseleave', () => {
            if (STATE._popoverLeaveTimer) return;
            // The panel stays open while the search box has the focus —
            // the user is typing, and the pointer may be anywhere.
            if (STATE._promptSearchFocused) return;
            STATE._popoverLeaveTimer = window.setTimeout(() => {
                STATE._popoverLeaveTimer = null;
                STATE.promptPopoverOpen = false;
                render();
            }, 200);
        });

        // The search box. Only the list is repainted, so the caret stays
        // where the user put it while typing.
        const search = panel.querySelector('#aibPromptSearch');
        if (search) {
            search.addEventListener('focus', () => {
                STATE._promptSearchFocused = true;
            });
            search.addEventListener('blur', (event) => {
                // The panel is rebuilt whenever the prompts change, and
                // removing the focused node fires this `blur` even though
                // the user is still typing in the search box. The flag is
                // only cleared when the focus really left the panel — the
                // rebuilt search box gets its focus back.
                const next = event && event.relatedTarget;
                if (next && panel.contains(next)) return;
                if (document.activeElement &&
                    document.activeElement.classList &&
                    document.activeElement.classList.contains('prompt-panel-search__input')) {
                    return;
                }
                STATE._promptSearchFocused = false;
            });
            search.addEventListener('select', () => {
                STATE._promptSearchCaret = search.selectionStart;
            });
            search.addEventListener('click', () => {
                STATE._promptSearchCaret = search.selectionStart;
            });
            search.addEventListener('keyup', () => {
                STATE._promptSearchCaret = search.selectionStart;
            });
            search.addEventListener('input', (event) => {
                STATE.promptSearch = event.target.value;
                STATE._promptSearchCaret = event.target.selectionStart;
                refreshPromptList();
            });
            search.addEventListener('keydown', (event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    if (STATE.promptSearch) {
                        STATE.promptSearch = '';
                        refreshPromptList();
                    } else {
                        STATE.promptPopoverOpen = false;
                        render();
                    }
                }
            });
        }

        panel.addEventListener('click', (event) => {
            // The group switcher. It re-renders the panel in place — the
            // popover is a body-level layer, so a full bar render would
            // not touch it.
            const tab = event.target.closest('[data-aib-tab]');
            if (tab) {
                event.stopPropagation();
                STATE.promptTab = tab.dataset.aibTab;
                renderPromptPopoverLayer();
                return;
            }
            // The close button in the title bar.
            const close = event.target.closest('[data-aib-close-popover]');
            if (close) {
                event.stopPropagation();
                STATE.promptPopoverOpen = false;
                render();
                return;
            }
            // The little "×" of the search box.
            const clearSearch = event.target.closest('[data-aib-clear-search]');
            if (clearSearch) {
                event.stopPropagation();
                STATE.promptSearch = '';
                const input = el('aibPromptSearch');
                if (input) {
                    input.value = '';
                    input.focus();
                    try { input.setSelectionRange(0, 0); } catch (_err) { /* noop */ }
                }
                refreshPromptList();
                return;
            }
            // 「清空」 — drop every prompt of the current group.
            const clearAll = event.target.closest('[data-aib-clear-history]');
            if (clearAll) {
                event.stopPropagation();
                clearPromptHistory();
                renderPromptPopoverLayer();
                return;
            }
            // The 「收藏」 star.
            const fav = event.target.closest('[data-aib-fav]');
            if (fav) {
                event.stopPropagation();
                toggleFavorite(fav.dataset.aibFav);
                return;
            }
            // The copy button.
            const copy = event.target.closest('[data-aib-copy]');
            if (copy) {
                event.stopPropagation();
                copyPrompt(copy.dataset.aibCopy, copy.closest('.prompt-row'));
                return;
            }
            const myPrompts = event.target.closest('#aibMyPromptsBtn');
            if (myPrompts) {
                event.stopPropagation();
                STATE.promptPopoverOpen = false;
                render();
                openPromptManager();
                return;
            }
            const del = event.target.closest('[data-aib-del-history]');
            if (del) {
                event.stopPropagation();
                const text = del.dataset.aibDelHistory;
                removeHistory(text);
                // The record store is the single source of truth, so the
                // pinned flag is dropped along with the prompt itself.
                STATE.pinned = STATE.pinned.filter((item) => item !== text);
                loadPinned();
                renderPromptPopoverLayer();
                return;
            }
            const row = event.target.closest('[data-aib-prompt]');
            if (row) {
                event.stopPropagation();
                STATE.promptPopoverOpen = false;
                applySuggestion(row.dataset.aibPrompt);
            }
        });
    }

    /**
     * Repaint just the list of the popover — the search box keeps its
     * focus and its caret while the rows change underneath it.
     */
    function refreshPromptList() {
        const list = el('aibPromptList');
        if (!list) return;
        list.innerHTML = renderPromptRows(promptPopoverItems());

        // The rows are new nodes, so the hover card has to be wired to
        // them again — the old ones are gone.
        bindPromptHoverCard(list);

        // The little "×" of the search box appears and disappears with the
        // text, so it is toggled here as well.
        const search = el('aibPromptSearch');
        if (!search) return;
        const wrap = search.parentElement;
        if (!wrap) return;
        let clear = wrap.querySelector('[data-aib-clear-search]');
        if (STATE.promptSearch && !clear) {
            clear = document.createElement('button');
            clear.type = 'button';
            clear.className = 'prompt-panel-search__clear';
            clear.setAttribute('data-aib-clear-search', '');
            clear.setAttribute('aria-label', '清除搜索');
            clear.setAttribute('title', '清除搜索');
            clear.innerHTML = svg('close', 12);
            wrap.appendChild(clear);
        } else if (!STATE.promptSearch && clear) {
            clear.remove();
        }
    }

    /**
     * Copy a prompt to the clipboard.
     *
     * The button flips to a check mark for a moment, so the user sees that
     * the copy worked.
     */
    function copyPrompt(text, row) {
        const content = String(text || '');
        if (!content) return;
        const done = () => {
            const button = row ? row.querySelector('[data-aib-copy]') : null;
            if (!button) return;
            button.innerHTML = svg('check', 13);
            button.classList.add('is-copied');
            window.setTimeout(() => {
                if (!button.isConnected) return;
                button.innerHTML = svg('copy', 13);
                button.classList.remove('is-copied');
            }, 1500);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(content).then(done).catch(() => {
                fallbackCopy(content);
                done();
            });
            return;
        }
        fallbackCopy(content);
        done();
    }

    /** The clipboard fallback for the browsers without the async API. */
    function fallbackCopy(text) {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        try { document.execCommand('copy'); } catch (_err) { /* ignore */ }
        area.remove();
    }

    /**
     * 清空 — drop every prompt of the active group.
     *
     * The favorites are cleared as well: the button only shows on the
     * 历史提示词 tab, so the favorites are left alone.
     */
    function clearPromptHistory() {
        const store = promptStore();
        if (!store) {
            STATE.history = [];
            try {
                window.localStorage.setItem(STORAGE_HISTORY, '[]');
            } catch (_err) { /* ignore */ }
            return;
        }
        store.list(STATE.type).forEach((record) => {
            store.remove(record.id);
        });
        loadHistory();
    }

    /**
     * 收藏 / 取消收藏一条提示词。
     *
     * The write goes to the server (the library is the source of truth),
     * so the panel is repainted once the write comes back — the heart in
     * the row has to show the state the server actually stored.
     */
    function toggleFavorite(text) {
        const store = promptStore();
        if (!store) return;
        const record = store.findByContent(text);
        if (!record) return;
        store.setFavorite(record.id, !record.favorite)
            .then((updated) => {
                // 服务端没有这条记录（本地兜底、或者服务端刚重启过）——
                // 重新写一条，收藏不能就这么丢掉。
                if (!updated) {
                    store.add(text, STATE.type, { favorite: !record.favorite });
                }
                renderPromptPopoverLayer();
                // The ghost completion reads the favorites, so it has to be
                // repainted too.
                refreshGhost();
            })
            .catch((err) => {
                toast('收藏失败：' + err.message);
            });
    }

    function placeholderFor() {
        switch (STATE.type) {
            case 'agent': return '输入指令，让 Agent 为你工作...';
            default: return '描述你想要创建的图片';
        }
    }

    function renderTools() {
        const disabled = STATE.sending ? ' disabled' : '';
        return '<div class="ai-input-bar__tools">' +
            '<input type="file" id="aibFileInput" accept="image/*" multiple style="display:none">' +
            '<button class="ai-input-bar__upload-btn" id="aibUploadBtn" aria-label="上传参考图"' + disabled + '>' +
            svg('upload', 18, 1.5) + '</button>' +
            '</div>';
    }

    function triggerButton(id, iconName, label, extraClass, tipText, disabled) {
        return '<button class="aib-dd-trigger ' + (extraClass || '') +
            (disabled ? ' aib-dd-trigger--open' : '') +
            '" id="' + id + '" type="button">' +
            (iconName ? '<span class="aib-dd-trigger__icon-prefix">' + svg(iconName, 14) + '</span>' : '') +
            '<span class="aib-dd-trigger__label">' + esc(label) + '</span>' +
            '<span class="aib-dd-trigger__chevron">' + svg('chevron', 14) + '</span>' +
            '</button>';
    }

    /**
     * OpenTu renders the model trigger through ModelDropdown's own
     * `model-dropdown__trigger--minimal` button (ModelDropdown.tsx:1066-1125):
     * a vendor mark, an orange `#`, the mono short code, then the chevron.
     * The other dropdowns reuse the generic `triggerButton`, but this one needs
     * its own markup so the hash/code styling lands on the right elements.
     */
    function modelTriggerButton(selected, ready) {
        // The markup lives in ``generation-picker.js`` — the batch canvas
        // renders the SAME trigger, so the two can never drift apart.
        const picker = window.MagpieGenerationPicker;
        if (!picker) return '';
        return picker.modelTriggerHtml(pickerCtx({
            ready: ready,
            disabled: STATE.sending,
        }), 'aibModelBtn');
    }

    /**
     * The composer's view of the shared picker
     * (``generation-picker.js``).
     *
     * Everything the picker needs to know about the composer lives here —
     * the module itself holds no state.
     */
    function pickerCtx(extra) {
        return Object.assign({
            type: STATE.type,
            model: () => STATE.model,
            options: () => STATE.options,
            params: () => STATE.params,
            count: () => STATE.count,
            advancedOpen: () => STATE.advancedOpen,
            ensureDefaults: () => ensureParamDefaults(),
            setParam: (paramId, value) => applyParam(paramId, value),
            clearParam: (paramId) => { delete STATE.params[paramId]; },
            setCount: (count) => { STATE.count = count; saveCanvasGenerationCount(count); },
            setAdvancedOpen: (open) => { STATE.advancedOpen = open; },
            onModel: (value) => selectModel(value),
            onRerender: () => render(),
        }, extra || {});
    }

    function renderControls(ready, selected) {
        const disabled = STATE.sending ? ' disabled' : '';
        const typeLabel = TYPE_LABELS[STATE.type] || '图片';
        const parts = [];

        // Order mirrors OpenTu: type → model → parameters → count.
        parts.push(triggerButton('aibTypeBtn', TYPE_ICONS[STATE.type], typeLabel,
            'aib-dd-trigger--type', '生成类型 (↑↓ Tab)', STATE.sending));

        parts.push(modelTriggerButton(selected, ready));

        // The Agent mode drives a chat model — it has no picture parameters
        // and no batch count.
        if (STATE.type !== 'agent') {
            const paramCount = compatibleParams().length;
            if (paramCount) {
                const picker = window.MagpieGenerationPicker;
                parts.push(picker
                    ? picker.paramTriggerHtml(pickerCtx(), 'aibParamBtn')
                    : triggerButton('aibParamBtn', null, '参数',
                        'aib-dd-trigger--param', '设置生成参数 (↑↓←→ Tab)', STATE.sending));
            }
        }

        if (STATE.type !== 'agent') {
            const picker = window.MagpieGenerationPicker;
            parts.push(picker
                ? picker.countTriggerHtml(pickerCtx({ disabled: STATE.sending }), 'aibCountBtn')
                : triggerButton('aibCountBtn', null, STATE.count + ' 个',
                    'aib-dd-trigger--count', '生成数量 (↑↓ Tab)', STATE.sending));
        }
        return parts.join('');
    }

    function renderSendButton(active) {
        const content = STATE.sending
            ? '<span class="ai-input-bar__send-spinner"></span>'
            : svg('send', 18);
        return '<button class="ai-input-bar__send-btn' + (active ? ' active' : '') +
            (STATE.sending ? ' loading' : '') + '" id="aibSendBtn" type="button" ' +
            'data-testid="ai-send-btn"' +
            (!active && !STATE.sending ? ' disabled' : '') + '>' + content + '</button>';
    }

    /**
     * The source the large hover preview uses.
     *
     * The chip itself renders the 160px thumbnail (a gallery reference is
     * stored by id, so only the thumbnail is cheap to fetch), but the hover
     * preview is meant to show the real picture — the full file for gallery
     * references, the data URL for uploaded ones.
     */
    function refLargeUrl(ref) {
        if (!ref) return '';
        if (ref.kind === 'id') return '/api/file/' + encodeURIComponent(ref.value);
        return ref.url || ref.value || '';
    }

    /**
     * The reference-image thumbnail strip — OpenTu's `SelectedContentPreview`.
     *
     * OpenTu (SelectedContentPreview.tsx:189-268):
     *   • one 36×36 chip per item, `object-fit: contain`
     *   • the remove button is invisible until the chip is hovered
     *   • the button carries a lucide `X`, not a text glyph
     *   • there is no "add" button inside the strip — adding happens through
     *     the upload / library buttons in the bottom bar
     *
     * The hover preview (a large copy of the image) is rendered by
     * `renderRefPreview()`, which portals into <body> the way OpenTu's
     * ReactDOM.createPortal does.
     */
    function renderPreview() {
        const cells = STATE.refs.map((ref, index) => {
            // An empty slot has no picture to show. The slot still exists —
            // it is the number the prompt refers to — but there is nothing
            // to put in the strip.
            if (!ref) return '';
            return '<div class="ai-input-bar__content-item ai-input-bar__content-item--image"' +
                ' data-aib-ref-index="' + index + '"' +
                (ref.name ? ' title="' + esc(ref.name) + '"' : '') + '>' +
                '<img src="' + esc(ref.url) + '" alt="">' +
                // The badge is the reference number: the same number the
                // `[图N]` marker points at, in the same order the provider
                // receives the pictures.
                '<span class="ai-input-bar__content-item__index">' + (index + 1) + '</span>' +
                '<button class="ai-input-bar__content-remove" data-aib-remove-ref="' + index +
                '" type="button" aria-label="移除参考图">' + svg('x', 10) + '</button>' +
                '</div>';
        }).join('');
        return '<div class="ai-input-bar__content-preview">' + cells + '</div>';
    }

    /* ── Inline reference chips ─────────────────────────────────────────
     *
     * The prompt keeps the plain `[图N]` marker — that is what the model
     * receives, and what the caret and the copy/paste work on. The chip is
     * only a *picture* of that marker: a highlight layer under the textarea
     * paints a small box with the thumbnail and the label over the marker.
     *
     * OpenTu does the same thing (CanvasAssociationHighlight.tsx): the layer
     * is transparent, the marker text inside it is transparent as well, and
     * the chip is absolutely positioned over it. The text never changes.
     */

    /**
     * Split the prompt into plain text and reference chips.
     *
     * A marker that points at a slot that does not exist at all stays
     * plain text — it is the user's prose, not a chip.
     *
     * A marker that points at an *empty* slot is a chip without a
     * picture: the number is still there, and it is still a reference,
     * but there is no thumbnail to draw. The slot is waiting for a
     * picture, and the user can see that.
     *
     * @param {string} prompt the prompt text
     * @param {Array} refs the slots
     * @returns {Array} segments: `{text}` for plain text, `{text, index}`
     *   for a reference marker, `{text, index, empty}` for a marker
     *   whose slot has no picture
     */
    function refChipSegments(prompt, refs) {
        const text = String(prompt || '');
        const total = Array.isArray(refs) ? refs.length : 0;
        if (!text || !total) return text ? [{ text: text }] : [];

        const segments = [];
        let cursor = 0;
        // A fresh regex per call: the shared one carries the `lastIndex` of
        // the previous match. The pattern is the same one the marker logic
        // uses, so a chip is drawn for every marker — the canonical
        // `[图片N]` and the legacy `[图N]` alike.
        const pattern = /\[图(?:片)?\s?(\d{1,2})\s?\]/g;
        let match;
        while ((match = pattern.exec(text)) !== null) {
            const number = parseInt(match[1], 10);
            // A marker for a slot that is not there at all stays plain text.
            if (!number || number < 1 || number > total) continue;
            if (match.index > cursor) {
                segments.push({ text: text.slice(cursor, match.index) });
            }
            const slot = number - 1;
            const empty = !refs[slot];
            segments.push(empty
                ? { text: match[0], index: slot, empty: true }
                : { text: match[0], index: slot });
            cursor = match.index + match[0].length;
        }
        if (cursor < text.length) segments.push({ text: text.slice(cursor) });
        return segments;
    }

    /**
     * The highlight layer that paints the reference chips.
     *
     * The layer mirrors the textarea's box and scroll position, so the
     * chips land exactly on the markers.
     */
    function renderRefChips() {
        const segments = refChipSegments(STATE.prompt, STATE.refs);
        if (!segments.some((segment) => segment.index != null)) return '';

        const html = segments.map((segment) => {
            if (segment.index == null) {
                return '<span aria-hidden="true">' + esc(segment.text) + '</span>';
            }
            const ref = STATE.refs[segment.index];
            if (!ref) {
                // The slot is empty: the picture was removed, but the
                // number the user wrote is still there.
                //
                // No thumbnail is drawn for it — an empty box would look
                // like a broken picture. The number itself is shown
                // instead, in a subdued style, so the user can see that
                // the slot is waiting for a picture.
                //
                // The chip has to draw the text itself: the highlight
                // layer is transparent, so a plain sizer would leave the
                // slot invisible instead of showing the number.
                const number = segment.index + 1;
                return '<span class="aib-ref-chip aib-ref-chip--empty"' +
                    ' data-aib-chip-index="' + segment.index + '">' +
                    // The sizer keeps the *text* of the marker in place, so
                    // the line breaks of the prompt stay exactly where the
                    // textarea puts them.
                    '<span class="aib-ref-chip__sizer" aria-hidden="true">' +
                    esc(segment.text) + '</span>' +
                    // The cover hides the marker text the textarea still
                    // holds — without it the raw `[图片 1 ]` shows through
                    // under the label, and the slot would read twice.
                    '<span class="aib-ref-chip__cover" aria-hidden="true"></span>' +
                    // The label stands in for the thumbnail: the number of
                    // the empty slot, in the muted style of a placeholder.
                    '<span class="aib-ref-chip__placeholder" ' +
                    'title="图片' + number + '（待添加）">图' + number + '</span>' +
                    '</span>';
            }
            const number = segment.index + 1;
            return '<span class="aib-ref-chip" data-aib-chip-index="' + segment.index + '">' +
                // The sizer keeps the *text* of the marker in place, so the
                // line breaks of the prompt stay exactly where the textarea
                // puts them.
                '<span class="aib-ref-chip__sizer" aria-hidden="true">' + esc(segment.text) + '</span>' +
                // The cover hides the marker text the textarea still holds.
                // It is as wide as the marker and painted in the input's own
                // background, so `[图片 1 ]` disappears behind it.
                '<span class="aib-ref-chip__cover" aria-hidden="true"></span>' +
                // The box is not `aria-hidden`: it carries the "replace"
                // button, which is a real control the keyboard has to reach.
                // The thumbnail is decorative next to the marker's own text,
                // which the textarea already exposes.
                '<span class="aib-ref-chip__box" title="图片' + number + '">' +
                '<span class="aib-ref-chip__thumb" aria-hidden="true">' +
                '<img src="' + esc(ref.url) + '" alt="">' +
                // The reference number, as a badge on the corner of the
                // picture: the same number the `[图N]` marker points at, in
                // the same order the provider receives the pictures.
                '<span class="aib-ref-chip__num">' + number + '</span>' +
                // The "replace" action. It is centred on the picture and
                // only shows up while the chip is hovered, so it never
                // crowds the prompt while the user is typing.
                '<button class="aib-ref-chip__swap" type="button" ' +
                'data-aib-chip-swap="' + segment.index + '" ' +
                'aria-label="更换引用图" title="更换引用图">' +
                svg('refresh', 14) +
                '</button>' +
                '</span>' +
                '</span>' +
                '</span>';
        }).join('');

        return '<div class="ai-input-bar__highlight-layer aib-ref-highlight" ' +
            'id="aibRefChips">' + html + '</div>';
    }

    /**
     * Repaint the highlight layer in place.
     *
     * The layer is refreshed on its own, without rebuilding the composer:
     * a full re-render would take the caret away from the user while they
     * are typing. Only the layer's own HTML is swapped, so the textarea
     * keeps its focus and its selection.
     */
    function refreshRefChips() {
        const host = el('aibBar');
        if (!host) return;
        const fresh = renderRefChips();
        const current = el('aibRefChips');
        if (fresh) {
            if (current) {
                current.outerHTML = fresh;
            } else {
                // The layer is not in the DOM yet — build it and put it in
                // front of the textarea. `el()` cannot be used here: the new
                // node has no id until it is parsed, and it is not in the
                // document yet.
                const rich = host.querySelector('.ai-input-bar__rich-input');
                const textarea = el('aibPrompt');
                if (rich && textarea) {
                    const holder = document.createElement('div');
                    holder.innerHTML = fresh;
                    rich.insertBefore(holder.firstElementChild, textarea);
                }
            }
        } else if (current) {
            current.remove();
        }
        syncRefHighlight();
        // A chip is taller than a line of text, so the line height has to
        // grow with it — otherwise the chip would cover the text around it.
        syncRefLineHeight();
        // The taller line changes how many rows the prompt takes, so the
        // textarea has to be resized again.
        autoGrow();
        // The chips are new nodes, so their click handlers have to be bound
        // again.
        bindRefChipClicks(host);
    }

    /* ── Inline ghost completion ──────────────────────────────────────
     *
     * When the text the user typed is the beginning of one of their
     * favorite prompts, the rest of that prompt is drawn faintly behind
     * the caret. Pressing space accepts it.
     *
     * It is drawn on a *layer under the textarea* — the same trick the
     * reference chips use. The textarea's own background is transparent,
     * so the faint text shows through, and the layer only has to agree
     * with the textarea's box down to the pixel.
     */

    /**
     * The favorite prompt the current input is the beginning of.
     *
     * Longest match wins: if two favorites share a prefix, the longer
     * one is the more specific suggestion.
     *
     * @returns {{content: string, rest: string}|null}
     */
    function ghostMatch() {
        const prompt = el('aibPrompt');
        if (!prompt) return null;
        // An IME composition is in flight — the text is still being
        // assembled, and a suggestion based on half a word is noise.
        if (STATE.composing) return null;

        const store = promptStore();
        if (!store || typeof store.favorites !== 'function') return null;

        const caret = prompt.selectionStart;
        if (caret == null) return null;
        const value = prompt.value || '';
        const prefix = value.slice(0, caret);
        if (!prefix || !prefix.trim()) return null;

        let best = null;
        const favorites = typeof store.activeFavorites === 'function'
            ? store.activeFavorites()
            : store.favorites();
        favorites.forEach((record) => {
            const content = record.content || '';
            if (content.length <= prefix.length) return;
            if (content.indexOf(prefix) !== 0) return;
            if (!best || content.length > best.content.length) {
                best = { content: content, rest: content.slice(prefix.length) };
            }
        });
        return best;
    }

    /**
     * The ghost layer's markup.
     *
     * The text the user actually typed is painted transparent (the
     * textarea shows it), and only the *remainder* of the favorite prompt
     * is painted — in the muted grey.
     */
    function renderGhost() {
        const match = ghostMatch();
        if (!match) return '';
        const prompt = el('aibPrompt');
        const prefix = prompt ? prompt.value.slice(0, prompt.selectionStart || 0) : '';
        return '<div class="ai-input-bar__ghost-layer" id="aibGhost">' +
            '<span class="ai-input-bar__ghost-prefix" aria-hidden="true">' + esc(prefix) + '</span>' +
            '<span class="ai-input-bar__ghost-text" aria-hidden="true">' + esc(match.rest) + '</span>' +
            '</div>';
    }

    /**
     * Repaint the ghost layer in place.
     *
     * Only the layer's own HTML is swapped — a full render would take the
     * caret away from the user while they are typing. Same treatment as
     * the reference chips.
     */
    function refreshGhost() {
        const host = el('aibBar');
        if (!host) return;
        const fresh = renderGhost();
        const current = el('aibGhost');
        if (fresh) {
            if (current) {
                current.outerHTML = fresh;
            } else {
                // The layer is not in the DOM yet — build it and put it
                // under the textarea. `el()` cannot be used here: the new
                // node has no id until it is parsed, and it is not in the
                // document yet.
                const rich = host.querySelector('.ai-input-bar__rich-input');
                const textarea = el('aibPrompt');
                if (rich && textarea) {
                    const holder = document.createElement('div');
                    holder.innerHTML = fresh;
                    rich.insertBefore(holder.firstElementChild, textarea);
                }
            }
        } else if (current) {
            current.remove();
        }
        const layer = el('aibGhost');
        const prompt = el('aibPrompt');
        if (layer && prompt) syncGhostBox(layer, prompt);
    }

    /**
     * Keep the ghost layer glued to the textarea.
     *
     * The layer mirrors the textarea's box and scroll position, so the
     * faint text starts exactly where the caret is.
     */
    function syncGhostBox(layer, prompt) {
        const cs = window.getComputedStyle(prompt);
        layer.style.width = prompt.clientWidth + 'px';
        layer.style.height = prompt.clientHeight + 'px';
        layer.style.padding = cs.padding;
        layer.style.fontSize = cs.fontSize;
        layer.style.lineHeight = cs.lineHeight;
        layer.style.fontFamily = cs.fontFamily;
        layer.style.letterSpacing = cs.letterSpacing;
        layer.scrollTop = prompt.scrollTop;
    }

    /**
     * Accept the ghost completion.
     *
     * The remainder is inserted at the caret and the caret moves past it,
     * so the user can carry on typing right where the suggestion ended.
     */
    function acceptGhost(match) {
        const prompt = el('aibPrompt');
        if (!prompt || !match) return;
        const caret = prompt.selectionStart == null ? prompt.value.length : prompt.selectionStart;
        const end = prompt.selectionEnd == null ? caret : prompt.selectionEnd;
        const before = prompt.value.slice(0, caret);
        const after = prompt.value.slice(end);
        prompt.value = before + match.rest + after;
        STATE.prompt = prompt.value;
        // The caret moves past the inserted text — the user carries on
        // typing right where the suggestion ended.
        //
        // The position is set *before* the render, because the render
        // rebuilds the ghost layer and that layer reads the caret from
        // the textarea. Leaving the caret at the old spot would paint the
        // suggestion again, in the wrong place.
        const position = caret + match.rest.length;
        try { prompt.setSelectionRange(position, position); } catch (_e) { /* noop */ }
        render();
        const next = el('aibPrompt');
        if (next) {
            next.focus();
            try { next.setSelectionRange(position, position); } catch (_e) { /* noop */ }
        }
    }
    /**
     * Let a click on an inline chip select its marker.
     *
     * The chip also carries a "replace" button. Its own handler stops the
     * event, so pressing it opens the gallery instead of moving the caret
     * onto the marker.
     */
    function bindRefChipClicks(host) {
        host.querySelectorAll('[data-aib-chip-index]').forEach((chip) => {
            if (chip.dataset.aibChipBound) return;
            chip.dataset.aibChipBound = '1';
            chip.addEventListener('mousedown', (event) => {
                event.preventDefault();
                event.stopPropagation();
                selectRefMarker(Number(chip.dataset.aibChipIndex));
            });
        });

        host.querySelectorAll('[data-aib-chip-swap]').forEach((button) => {
            if (button.dataset.aibSwapBound) return;
            button.dataset.aibSwapBound = '1';
            button.addEventListener('mousedown', (event) => {
                // The chip's own handler would move the caret onto the
                // marker; the gallery is what the user asked for.
                event.preventDefault();
                event.stopPropagation();
            });
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                replaceRef(Number(button.dataset.aibChipSwap));
            });
        });
    }

    /* ── Reference markers ──────────────────────────────────────────────
     *
     * A reference marker points at one of the attached pictures by its
     * position in `STATE.refs`. The number is the *one-based index* of the
     * picture, which is exactly the order the provider receives the images
     * in — `_normalize_reference_images` keeps the order and the queue
     * appends one `image` part per reference. So `[图片 1 ]` is the first
     * picture the model sees.
     *
     * The three model families Magpie talks to all number their input
     * images the same way:
     *   - Seedream (豆包) uses Chinese numbers natively: "图1 的女生穿图2 的风衣"
     *   - GPT Image uses "Image 1" / "the first image"
     *   - Gemini / Nano Banana uses "image 1" / "the first image"
     * so the marker reads as the literal translation of all three.
     */

    /**
     * The marker that points at a reference picture.
     *
     * The canonical spelling is `[图片 N ]` (see `refMarkerText`), but the
     * shorter `[图N]` is still accepted so a prompt that was written before
     * the marker was widened keeps working — both point at the same
     * picture. The spaces are optional in the pattern.
     */
    const REF_MARKER_RE = /\[图(?:片)?\s?(\d{1,2})\s?\]/g;

    /**
     * Chinese numerals → int. Handles the numbers a person actually types
     * when they number their reference pictures: 一 … 十, 十一 … 十九, 二十,
     * plus the digit form. Returns 0 for anything it does not understand.
     */
    function cnNumToInt(text) {
        const raw = String(text || '').trim();
        if (!raw) return 0;
        if (/^\d+$/.test(raw)) return parseInt(raw, 10);

        const digits = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
            '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
        const units = { '十': 10, '百': 100 };

        // Pure digit form with a unit: 十 = 10, 十五 = 15.
        let total = 0;
        let section = 0;
        let number = 0;
        let seen = false;
        for (const ch of raw) {
            if (Object.prototype.hasOwnProperty.call(digits, ch)) {
                number = digits[ch];
                seen = true;
            } else if (Object.prototype.hasOwnProperty.call(units, ch)) {
                const unit = units[ch];
                section += (number || 1) * unit;
                number = 0;
                seen = true;
            } else {
                return 0;
            }
        }
        if (!seen) return 0;
        total = section + number;
        return total;
    }

    /* ── The slots the reference pictures live in ──────────────────────
     *
     * A picture and the number the prompt calls it by are two different
     * things. The *slot* is the number's home: slot 0 is "图一", slot 1
     * is "图二", and so on. A slot can be empty — the user removed the
     * picture, but the words they wrote still say "图一".
     *
     * The slot list is therefore sparse: `STATE.refs[slot]` is the
     * picture in that slot, or `null` when the slot is empty. The slot
     * number never changes, so removing a picture never renumbers the
     * others and never rewrites the prompt.
     */

    /**
     * The canonical marker text for a reference index.
     *
     * The marker spells out "图片" — and keeps a space before and after the
     * number — on purpose. The marker doubles as the *space* the inline chip
     * is drawn into, so it has to be wide enough to hold the thumbnail and
     * the label without clipping them:
     *
     *     [图1]     32.1px   the label ("图片1") does not even fit
     *     [图片1]   47.1px   the label fits, but the thumbnail is squeezed
     *     [图片 1]  51.3px   thumbnail 16px + label 31px + gap 2px — fits
     *     [图片 1 ] 55.4px   room for a slightly bigger thumbnail
     *
     * (Measured with the archived `scripts/archive/_measure_chip_budget.py`.)
     * The trailing space is never seen: the chip covers the marker, and the
     * chip's own box hugs its content.
     *
     * @param {number} index zero-based index into `STATE.refs`
     */
    function refMarkerText(index) {
        return '[图片 ' + (index + 1) + ' ]';
    }

    /* ── The slots ────────────────────────────────────────────────────
     *
     * The reference pictures live in a *sparse* list: the list is a list of
     * slots, and a slot that holds no picture is `null`.
     *
     * The slot number is the number the prompt refers to the picture by —
     * "图一" is slot 0, "图二" is slot 1. Removing a picture therefore
     * empties its slot instead of closing the gap: the picture behind it
     * keeps its number, and the text of the prompt is not touched at all.
     *
     * That is what makes the composer forgiving. The user writes "把图一和
     * 图二拼在一起", removes the first picture, and the "图一" in the prompt
     * stays "图一" — it just has no thumbnail behind it any more. Adding a
     * picture fills the free slot again, and the "图一" becomes a thumbnail
     * once more.
     */

    /**
     * The pictures that are actually attached, in slot order.
     *
     * The empty slots are skipped, so this is the list the *provider*
     * sees: the pictures are sent in the order they sit in, and the model
     * numbers them by that order.
     *
     * @returns {Array} the attached pictures
     */
    function occupiedRefs() {
        return STATE.refs.filter(Boolean);
    }

    /**
     * How many pictures are attached.
     *
     * The empty slots do not count — the provider never sees them.
     *
     * @returns {number} the number of attached pictures
     */
    function refCount() {
        let count = 0;
        for (const ref of STATE.refs) {
            if (ref) count += 1;
        }
        return count;
    }

    /**
     * The number of slots the composer is holding.
     *
     * The slots are numbered from one, and the last one may be empty —
     * that is how a freed slot stays addressable.
     *
     * @returns {number} the number of slots
     */
    function slotCount() {
        return STATE.refs.length;
    }

    /**
     * The first slot that holds no picture.
     *
     * A new picture goes into the lowest free slot, so the "图一" the user
     * wrote keeps its picture again as soon as one is added.
     *
     * @returns {number} the zero-based slot number, or -1 when there is
     *   no free slot
     */
    function firstFreeSlot() {
        for (let i = 0; i < STATE.refs.length; i += 1) {
            if (!STATE.refs[i]) return i;
        }
        return -1;
    }

    /**
     * The slot a new picture goes into.
     *
     * A free slot is reused before a new one is opened, so removing a
     * picture and adding one again puts the picture back where it was.
     *
     * @returns {number} the zero-based slot number
     */
    function nextSlot() {
        const free = firstFreeSlot();
        return free >= 0 ? free : STATE.refs.length;
    }

    /**
     * Is the slot holding a picture?
     *
     * @param {number} index zero-based slot number
     * @returns {boolean} true when the slot holds a picture
     */
    function slotOccupied(index) {
        return Boolean(STATE.refs[index]);
    }

    /**
     * The loose spellings of a reference, as matchable patterns.
     *
     * Two shapes are recognised:
     *   - 第N张图 / 第N张图片 / 第N个图  ("the Nth picture")
     *   - 图N / 图片N / 图 N            ("picture N")
     *
     * The patterns are shared by the single-token normaliser (typing) and
     * the whole-text normaliser (pasting), so both agree on what a
     * reference looks like.
     */
    const REF_LOOSE_PATTERNS = [
        // 第N张图 / 第N张图片 / 第N个图
        { re: /第\s*([0-9一二两三四五六七八九十零〇百]+)\s*张\s*(?:图片|图)/g, group: 1 },
        // 图N / 图片N / 图 N
        { re: /(?:图片|图)\s*([0-9一二两三四五六七八九十零〇百]+)/g, group: 1 },
    ];

    /**
     * Is the character in front of a reference candidate a word character?
     *
     * `3D图1` and `abc图1` are not references — the digits or the letters
     * belong to the word that precedes them.
     *
     * @param {string} char the character before the candidate
     * @returns {boolean} true when the candidate is glued to a word
     */
    function isWordCharBefore(char) {
        return /[0-9A-Za-z]/.test(char || '');
    }

    /**
     * Is the character behind a reference candidate a word character?
     *
     * `图1a` and `图1x` are not references either — the trailing letter
     * belongs to the next word.
     *
     * @param {string} char the character after the candidate
     * @returns {boolean} true when the candidate is glued to a word
     */
    function isWordCharAfter(char) {
        return /[0-9A-Za-z]/.test(char || '');
    }

    /**
     * The number a loose reference points at, or 0 when it is not a
     * reference at all.
     *
     * A candidate is only a reference when it points at a picture that is
     * actually attached — otherwise the words are just prose ("画一张图1风格
     * 的海报" is not a reference) and must be left alone.
     *
     * @param {string} matched the matched numeral
     * @param {number} total how many pictures are attached
     * @returns {number} the one-based reference number, or 0
     */
    function refNumberOf(matched, total) {
        const number = cnNumToInt(matched);
        if (!number || number < 1 || number > total) return 0;
        return number;
    }

    /**
     * Normalise the loose ways a person writes "picture one" into the
     * canonical marker.
     *
     * Recognised: 图1, 图 1, 图片1, 图片一, 图十, 第一张图, 第1张图, 第二张图片.
     * A candidate is only rewritten when it points at a picture that is
     * actually attached — otherwise the words are just prose ("画一张图1风格的海报"
     * is not a reference) and must be left alone.
     *
     * The left boundary keeps `3D图1` and `abc图1` untouched: the character
     * before the candidate may not be an ASCII letter or digit.
     */
    function normalizeRefMarkers(value, caret, refs) {
        const text = String(value || '');
        const total = Array.isArray(refs) ? refs.length : 0;
        if (!text || !total) return null;

        const pos = caret == null ? text.length : Math.max(0, Math.min(caret, text.length));
        const before = text.slice(0, pos);

        // The candidate has to end exactly at the caret: it is the token the
        // user just finished typing.
        //
        // Both patterns carry the `g` flag — `exec()` on a non-global regex
        // always restarts at index 0 and never returns null, which would
        // spin this loop forever.
        for (const candidate of REF_LOOSE_PATTERNS) {
            candidate.re.lastIndex = 0;
            let match = null;
            let last = null;
            while ((match = candidate.re.exec(before)) !== null) last = match;
            if (!last) continue;

            // The candidate has to end exactly at the caret — it is the
            // token the user just finished typing. Without this the
            // canonical marker `[图片 1 ]` would match its own inner `图1`
            // and the rest of the prompt would be swallowed.
            if (last.index + last[0].length !== pos) continue;

            // A candidate that sits inside brackets is already a marker.
            if (before[last.index - 1] === '[') continue;

            const number = refNumberOf(last[candidate.group], total);
            if (!number) continue;

            // Left boundary: `3D图1` / `abc图1` are not references.
            const start = last.index;
            const prev = start > 0 ? before[start - 1] : '';
            if (isWordCharBefore(prev)) continue;

            // Right boundary: the character after the caret may not run
            // into the token.
            const afterChar = text[pos] || '';
            if (isWordCharAfter(afterChar)) continue;

            const raw = last[0];
            const replacement = refMarkerText(number - 1);
            return {
                start: start,
                end: pos,
                text: text.slice(0, start) + replacement + text.slice(pos),
                caret: start + replacement.length,
                replacement: replacement,
                raw: raw,
            };
        }
        return null;
    }

    /**
     * Every loose reference in a text, with its position and its number.
     *
     * The rules are the ones the single-token path uses:
     *   - the character in front may not be a letter or a digit
     *     (`3D图1` is not a reference),
     *   - the character behind may not be a letter or a digit
     *     (`图1a` is not a reference),
     *   - a candidate inside brackets is already a marker and is left
     *     alone,
     *   - a candidate inside an `@` query is left alone as well: the user
     *     is still typing the query of the reference menu, and rewriting
     *     it would fight with the menu.
     *
     * Two candidates that overlap are resolved by taking the longer one:
     * `第1张图` also matches the `图` of `第1张图片`, and the more
     * specific pattern has to be the one that counts.
     *
     * The number is *not* checked against the number of attached
     * pictures here — the caller decides what a number that is out of
     * range means (a reference that has to become a marker, or one that
     * has to be dropped).
     *
     * @param {string} text the text to scan
     * @param {number} atStart start of the `@` query at the caret, or -1
     * @param {number} atEnd end of the `@` query at the caret, or -1
     * @returns {Array} the candidates: `{start, end, number}`
     */
    function collectLooseRefs(text, atStart, atEnd) {
        const found = [];
        for (const candidate of REF_LOOSE_PATTERNS) {
            candidate.re.lastIndex = 0;
            let match = null;
            while ((match = candidate.re.exec(text)) !== null) {
                const start = match.index;
                const end = start + match[0].length;
                // A candidate that sits inside brackets is already a marker.
                if (text[start - 1] === '[') continue;
                // A candidate inside the `@` query belongs to the reference
                // menu, not to the prompt.
                if (atStart >= 0 && start >= atStart && end <= atEnd) continue;
                // Left boundary: `3D图1` / `abc图1` are not references.
                if (isWordCharBefore(start > 0 ? text[start - 1] : '')) continue;
                // Right boundary: `图1a` is not a reference.
                if (isWordCharAfter(text[end] || '')) continue;
                const number = cnNumToInt(match[candidate.group]);
                if (!number) continue;
                found.push({ start: start, end: end, number: number });
            }
        }
        if (!found.length) return found;

        // The candidates are sorted by their position, and the ones that
        // overlap an earlier one are dropped — the earlier one is the
        // longer (and therefore the more specific) match.
        found.sort((a, b) => (a.start - b.start) || (b.end - a.end));
        const accepted = [];
        let cursor = -1;
        for (const item of found) {
            if (item.start < cursor) continue;
            accepted.push(item);
            cursor = item.end;
        }
        return accepted;
    }

    /**
     * Normalise *every* loose reference in a text, not just the one the
     * caret happens to sit at the end of.
     *
     * Typing puts the caret right behind the token that was just written,
     * so the single-token normaliser above is enough for that. A *pasted*
     * prompt is different: the caret ends up at the end of the pasted
     * block, and every reference in the middle of that block sits
     * somewhere else entirely. None of them would ever be rewritten, and
     * the pasted references would stay plain prose instead of turning into
     * chips.
     *
     * So the whole text is scanned here, and every candidate that points
     * at an attached picture is rewritten.
     *
     * The rules are the ones the single-token path uses:
     *   - the number has to point at an attached picture,
     *   - the character in front may not be a letter or a digit
     *     (`3D图1` is not a reference),
     *   - the character behind may not be a letter or a digit
     *     (`图1a` is not a reference),
     *   - a candidate inside brackets is already a marker and is left
     *     alone,
     *   - a candidate inside an `@` query is left alone as well: the user
     *     is still typing the query of the reference menu, and rewriting
     *     it would fight with the menu.
     *
     * The `@` rule is what separates *typing* from *pasting*. While the
     * user types `@图`, the `图` is a menu query and not a reference — but
     * a pasted prompt is not a query at all, and the `@` in it is just
     * prose. `skipAtQuery` turns the rule off for the paste path, so
     * `参考 @图1 和 @图2` becomes two references instead of one.
     *
     * @param {string} value the text to scan
     * @param {number} caret where the caret sits in the text
     * @param {Array} refs the attached pictures
     * @param {boolean} skipAtQuery whether a candidate inside the `@`
     *   query at the caret belongs to the menu (true) or to the prompt
     *   (false)
     * @returns {{text: string, caret: number, changed: boolean}|null} null
     *   when there was nothing to rewrite
     */
    function normalizeRefMarkersInText(value, caret, refs, skipAtQuery) {
        const text = String(value || '');
        const total = Array.isArray(refs) ? refs.length : 0;
        if (!text || !total) return null;

        const pos = caret == null ? text.length : Math.max(0, Math.min(caret, text.length));

        // The `@` query the caret is in. The candidate inside it belongs to
        // the reference menu, not to the prompt.
        const atQuery = skipAtQuery === false ? null : findAtQuery(text, pos);
        const atStart = atQuery ? atQuery.start : -1;
        const atEnd = atQuery ? atQuery.end : -1;

        // Every candidate is collected first, and the longest match wins
        // when two of them overlap: `第1张图` also matches the `图` of
        // `第1张图片`, and the more specific pattern has to be the one
        // that counts.
        //
        // A candidate that points at a picture that is *not* attached is
        // prose ("画一张图1风格的海报"), not a reference — it is left
        // alone.
        const styleRanges = [];
        (STATE.styles || []).forEach((st) => {
            if (!st.name) return;
            let from = 0;
            while (true) { const idx = text.indexOf('@' + st.name, from); if (idx < 0) break; styleRanges.push([idx, idx + 1 + st.name.length]); from = idx + 1; }
        });
        const accepted = collectLooseRefs(text, atStart, atEnd)
            .filter((item) => refNumberOf(item.number, total))
            .filter((item) => !styleRanges.some((r) => item.start < r[1] && item.end > r[0]));
        if (!accepted.length) return null;

        let out = '';
        let shift = 0;
        let changed = false;
        let readCursor = 0;
        for (const item of accepted) {
            const replacement = refMarkerText(item.number - 1);
            out += text.slice(readCursor, item.start) + replacement;
            readCursor = item.end;
            changed = true;
            // The caret keeps its place: the rewrite may have happened
            // before it, so the shift is tracked.
            if (item.start < pos) shift += replacement.length - (item.end - item.start);
        }
        if (!changed) return null;
        out += text.slice(readCursor);
        return {
            text: out,
            caret: Math.max(0, Math.min(out.length, pos + shift)),
            changed: true,
        };
    }

    /**
     * Tidy the whitespace a removed reference leaves behind.
     *
     * 「把图一和图二拼在一起」 loses its `图一`, and the `和` it left
     * behind dangles: 「把和图二拼在一起」. The dangling conjunction and
     * the double spaces are removed here, so the text still reads like a
     * sentence.
     *
     * @param {string} value the text
     * @returns {string} the tidied text
     */
    function tidyText(value) {
        const text = String(value || '');
        if (!text) return text;
        return text
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/([，。！？、,.!?;；:：])[ \t]*[ \t]*/g, '$1')
            .replace(/[ \t]+([，。！？、,.!?;；:：])/g, '$1')
            .replace(/[ \t]+(和|与|及|以及|跟|跟和)/g, '')
            .replace(/(和|与|及|以及|跟)[ \t]*$/, '')
            .trim();
    }

    /**
     * Drop the markers that point at a picture that is not attached (any
     * more). Returns the cleaned text and the number of markers removed.
     */
    function validateRefMarkers(value, refs) {
        const text = String(value || '');
        const total = Array.isArray(refs) ? refs.length : 0;
        let removed = 0;
        const next = text.replace(REF_MARKER_RE, (whole, digits) => {
            const number = parseInt(digits, 10);
            // A marker that points at a slot that does not exist at all is
            // dropped — there is no such number in the composer.
            //
            // A marker that points at an *empty* slot is kept: the slot is
            // still there, it just has no picture at the moment. The user
            // removed the picture and may add another one, and the words
            // they wrote are still about that slot.
            if (!number || number < 1 || number > total) {
                removed += 1;
                return '';
            }
            return whole;
        });
        return { text: removed ? next.replace(/[ \t]{2,}/g, ' ').trim() : text, removed: removed };
    }

    /**
     * Drop the markers that point at an empty slot.
     *
     * An empty slot has no picture, so a marker pointing at it would tell
     * the model about an image that is not in the request. It is dropped
     * from the copy that travels — the composer's own text keeps it, so
     * the user still sees the "图一" waiting for its picture.
     *
     * @param {string} value the prompt
     * @param {Array} refs the slots
     * @returns {string} the prompt without the dangling markers
     */
    function dropEmptySlotMarkers(value, refs) {
        const text = String(value || '');
        const list = Array.isArray(refs) ? refs : [];
        if (!text || !list.length) return text;

        let removed = 0;
        const next = text.replace(REF_MARKER_RE, (whole, digits) => {
            const number = parseInt(digits, 10);
            if (!number || number < 1 || number > list.length) return whole;
            if (list[number - 1]) return whole;
            // The slot is empty — the marker has no picture to point at.
            removed += 1;
            return '';
        });
        if (!removed) return text;
        return tidyText(next);
    }

    /**
     * Map the slots onto the numbers the provider uses.
     *
     * The provider only ever sees the pictures that are attached, and it
     * numbers them by the order it received them. The composer numbers
     * them by *slot*, and a slot can be empty — so the two numbering
     * schemes do not have to agree.
     *
     * The prompt that goes upstream therefore has to be renumbered: a
     * marker that says "图三" while slot 2 is empty and slot 3 holds a
     * picture has to become "图二" on the way out, because that is the
     * number the provider gave that picture.
     *
     * @param {string} value the prompt
     * @param {Array} refs the slots
     * @returns {{text: string, renumbered: number}} the renumbered prompt
     */
    function remapRefMarkersForSend(value, refs) {
        const text = String(value || '');
        const list = Array.isArray(refs) ? refs : [];
        if (!text || !list.length) return { text: text, renumbered: 0 };

        // The slot → provider number map. The empty slots are skipped, so
        // the numbers the provider uses are the ones it was given.
        const map = {};
        let next = 1;
        for (let slot = 0; slot < list.length; slot += 1) {
            if (!list[slot]) continue;
            map[slot + 1] = next;
            next += 1;
        }

        let renumbered = 0;
        const next2 = text.replace(REF_MARKER_RE, (whole, digits) => {
            const number = parseInt(digits, 10);
            if (!number) return whole;
            const target = map[number];
            // The slot is empty — the marker has no picture to point at.
            // It is left as it is; the caller drops it.
            if (!target) return whole;
            const canonical = refMarkerText(target - 1);
            if (canonical !== whole) renumbered += 1;
            return canonical;
        });
        return { text: renumbered ? next2 : text, renumbered: renumbered };
    }

    /**
     * React to what the user just typed.
     *
     * Two things happen here:
     *   1. A loose "图1" / "图一" is rewritten into the canonical `[图N]`
     *      marker, so the prompt always uses one spelling.
     *   2. An `@` opens the reference menu (or keeps it open while the
     *      query grows).
     *
     * The IME guard lives here because `input` events do not carry
     * `isComposing` — the flag is set from `keydown`.
     */
    /**
     * Rewrite every marker in the prompt into the canonical spelling.
     *
     * The composer writes `[图片 1 ]`, but a prompt that was written before
     * the marker was widened still says `[图1]`. The short spelling is
     * narrower than the chip that is drawn over it, so its label would be
     * clipped — the marker has to be widened as well.
     *
     * Only the *spelling* changes: the number stays, so the marker still
     * points at the same picture.
     *
     * @param {string} value the prompt
     * @returns {{text: string, caret: number, changed: boolean}|null}
     */
    function canonicalizeRefMarkers(value, caret) {
        const text = String(value || '');
        if (!text) return null;
        const pos = caret == null ? text.length : Math.max(0, Math.min(caret, text.length));

        // A fresh regex per call: the shared one carries the `lastIndex` of
        // the previous match.
        const pattern = /\[图(?:片)?\s?(\d{1,2})\s?\]/g;
        let out = '';
        let cursor = 0;
        let shift = 0;
        let changed = false;
        let match = null;
        while ((match = pattern.exec(text)) !== null) {
            const number = parseInt(match[1], 10);
            if (!number) continue;
            const whole = match[0];
            const canonical = refMarkerText(number - 1);
            if (canonical === whole) continue;
            changed = true;
            out += text.slice(cursor, match.index) + canonical;
            cursor = match.index + whole.length;
            // The caret keeps its place in the text: the rewrite may have
            // happened before it, so the shift is tracked.
            if (match.index < pos) shift += canonical.length - whole.length;
        }
        if (!changed) return null;
        out += text.slice(cursor);
        return {
            text: out,
            caret: Math.max(0, Math.min(out.length, pos + shift)),
            changed: true,
        };
    }

    /**
     * Re-scan the prompt and turn every loose reference into a marker.
     *
     * This is the entry point for the cases where the *references* change
     * instead of the text: a picture was attached, a picture was replaced,
     * a picture was removed. A prompt that was written before the pictures
     * were attached ("把图1里的人换成…") only becomes a real reference
     * once the pictures are there, so the prompt has to be scanned again
     * whenever the reference list changes.
     *
     * The text is edited in place, without a full `render()`: a rebuild
     * would reset the selection, and the user may be in the middle of
     * typing.
     *
     * @returns {boolean} true when the prompt was rewritten
     */
    function syncRefMarkers() {
        // An IME composition is in flight — the text is still being
        // assembled and must not be rewritten.
        if (STATE.composing) return false;

        // The textarea is the source of truth while the composer is on
        // screen. Before the first paint there is no textarea yet, and the
        // prompt still lives in the state — the scan has to work on it as
        // well, otherwise the references of a prefilled prompt would never
        // be recognised.
        const prompt = el('aibPrompt');
        const value = prompt ? prompt.value : String(STATE.prompt || '');
        if (!value) return false;

        const caret = prompt
            ? (prompt.selectionStart == null ? prompt.value.length : prompt.selectionStart)
            : value.length;

        // The whole text is scanned, not only the token the caret sits
        // behind. The user may have written the prompt *before* the
        // pictures were attached — "把图一和图二拼在一起" — and every one of
        // those references has to turn into a marker now that the pictures
        // are there.
        //
        // The `@` query is only left alone while the reference menu is
        // open: the user is still typing the query then, and rewriting it
        // would fight with the menu. A closed menu means the `@` is
        // ordinary prose, so the reference behind it is a reference.
        const normalized = normalizeRefMarkersInText(
            value, caret, STATE.refs, !STATE.refMenu.open);
        if (!normalized) return false;

        STATE.prompt = normalized.text;
        if (!prompt) return true;

        prompt.value = normalized.text;
        try { prompt.setSelectionRange(normalized.caret, normalized.caret); }
        catch (_e) { /* noop */ }
        autoGrow();
        refreshRefChips();
        return true;
    }

    /**
     * Is this `input` event the result of a paste?
     *
     * The `InputEvent.inputType` tells the two apart. The plain paste is
     * `insertFromPaste`; the other two are the ways a browser can report a
     * paste that carried something other than plain text — a quotation or
     * a drop into a selection.
     *
     * A paste that went through an IME arrives as `insertCompositionText`
     * instead, and it is covered by the `paste` listener — the browser
     * still fires `paste` before the text lands.
     *
     * @param {string} inputType the `inputType` of the event
     * @returns {boolean} true when the text came from the clipboard
     */
    function isPasteInputType(inputType) {
        return inputType === 'insertFromPaste' ||
            inputType === 'insertFromPasteAsQuotation' ||
            inputType === 'insertFromPasteInto';
    }

    /**
     * React to what the user just typed.
     *
     * Two things happen here:
     *   1. A loose "图1" / "图一" is rewritten into the canonical `[图N]`
     *      marker, so the prompt always uses one spelling.
     *   2. An `@` opens the reference menu (or keeps it open while the
     *      query grows).
     *
     * The IME guard lives here because `input` events do not carry
     * `isComposing` — the flag is set from `keydown`.
     *
     * @param {boolean} pasted true when the text came from the clipboard.
     *   A paste is not a keystroke: an `@图1` in a pasted prompt is prose
     *   that has to become a reference, while an `@图1` the user typed is
     *   the query of the reference menu and must be left alone.
     */
    function handlePromptInput(pasted) {
        const prompt = el('aibPrompt');
        if (!prompt) return;

        /* The user is typing again — the composer goes back to behaving the
           way it always does (expand while focused, shrink when empty). */
        STATE.justCleared = false;

        // While an IME composition is running the text is still being
        // assembled — rewriting it now would break the composition.
        if (STATE.composing) return;

        const caret = prompt.selectionStart == null
            ? prompt.value.length : prompt.selectionStart;

        // 0. Widen the markers that were written before the format changed.
        //    The short spelling is narrower than the chip, so its label
        //    would be clipped.
        let caretPos = caret;
        let text = prompt.value;
        const canonicalized = canonicalizeRefMarkers(text, caret);
        if (canonicalized) {
            text = canonicalized.text;
            caretPos = canonicalized.caret;
            prompt.value = text;
            STATE.prompt = text;
            try { prompt.setSelectionRange(caretPos, caretPos); }
            catch (_e) { /* noop */ }
            autoGrow();
            refreshRefChips();
        }

        // 1. Normalise the loose reference spellings.
        //
        //    The whole text is scanned, not only the token the caret sits
        //    behind: a *pasted* prompt puts the caret at the end of the
        //    pasted block, so a single-token normaliser would never touch
        //    the references in the middle of it.
        //
        //    `skipAtQuery` is false for a paste: the `@` in a pasted
        //    prompt is prose, not the query of the reference menu, so
        //    `@图1` has to become a reference like any other.
        const normalized = normalizeRefMarkersInText(
            text, caretPos, STATE.refs, !pasted);
        if (normalized) {
            prompt.value = normalized.text;
            STATE.prompt = normalized.text;
            try { prompt.setSelectionRange(normalized.caret, normalized.caret); }
            catch (_e) { /* noop */ }
            autoGrow();
            // The rewrite changed the text without firing an `input` event,
            // so the chips are repainted here.
            refreshRefChips();
        }

        // 2. The `@` menu. Typing `@` opens it; the query grows with every
        //    keystroke until the caret leaves the `@` word.
        //
        //    A paste does not open the menu: the text it brought is a
        //    finished prompt, not a query the user is typing.
        if (!pasted) {
            const query = findAtQuery(prompt.value, normalized ? normalized.caret : caretPos);
            if (query) {
                if (!STATE.refMenu.open || STATE.refMenu.query !== query.query) {
                    openRefMenu(query.query);
                } else {
                    STATE.refMenu.query = query.query;
                    refreshRefMenu();
                }
                return;
            }
        }
        if (STATE.refMenu.open) closeRefMenu();
    }

    /**
     * Build the reference mapping block that is appended to the prompt that
     * goes upstream.
     *
     * `[图片 1 ]` already tells the model which picture it is. What it does not
     * spell out is the *thing* inside the picture: `[图片 1 ]的椅子` means "the
     * chair in picture 1", and models handle that sentence much better when
     * the mapping is spelled out at the end of the prompt, where it gets the
     * most attention.
     *
     * The three model families Magpie talks to number their input images
     * the same way — by position — but they phrase it differently:
     *   - Seedream (豆包) uses Chinese numbers natively: "图1 的女生穿图2 的风衣"
     *   - GPT Image uses "Image 1" / "the first image"
     *   - Gemini / Nano Banana uses "image 1" / "the first image"
     * so the block is written in the language the model expects.
     *
     * The user's own words are never rewritten — the block is *added*, and
     * only to the copy that is sent upstream. The input box and the history
     * keep the original text.
     *
     * @param {string} prompt the user's prompt
     * @param {Array} refs the attached pictures
     * @param {string} vendor the model vendor, for the wording
     * @returns {string} the block to append (empty when there is nothing to say)
     */
    function buildReferenceHints(prompt, refs, vendor) {
        const text = String(prompt || '');
        const total = Array.isArray(refs) ? refs.length : 0;
        if (!text || !total) return '';

        // `[图片 1 ]的椅子` / `[图1]中的椅子` / `[图片 1 ]里的椅子` — the marker
        // followed by a possessive phrase.
        //
        // The subject stops at the next marker as well: in
        // `调性和环境变成[图片 1 ]` the phrase before the *second* marker is
        // `调性和环境变成`, and the marker itself must not be swallowed —
        // otherwise the mapping would say "the 调性和环境变成[图片 in image 1".
        const hints = [];
        const seen = {};
        const pattern = /\[图(?:片)?\s?(\d{1,2})\s?\]\s*(?:的|中的|里的|内的)\s*([^\s，。！？、,.!?;；:：\[\]]{1,20})/g;
        let match;
        while ((match = pattern.exec(text)) !== null) {
            const number = parseInt(match[1], 10);
            if (!number || number < 1 || number > total) continue;
            const subject = match[2].trim();
            if (!subject) continue;
            const key = number + '|' + subject;
            if (seen[key]) continue;
            seen[key] = true;
            hints.push({ number: number, subject: subject });
        }
        if (!hints.length) return '';

        const key = String(vendor || '').toLowerCase();
        // Seedream and the other Chinese-first models read Chinese numbers.
        // The vendor key comes from `modelVendor` (api-config.js:2660).
        const chinese = key === 'bytedance' || key === 'zhipu' || key === 'qwen' ||
            key === 'wan' || key === 'baidu' || key === 'minimax';

        const lines = hints.map((hint) => {
            if (chinese) {
                return '图' + hint.number + '的' + hint.subject +
                    '指的是图' + hint.number + '画面中的' + hint.subject + '主体。';
            }
            return '"the ' + hint.subject + ' in image ' + hint.number + '" refers to the ' +
                hint.subject + ' shown in image ' + hint.number + '.';
        });

        const header = chinese ? '参考图说明：' : 'Reference mapping:';
        return '\n\n' + header + '\n' + lines.join('\n');
    }

    /**
     * The clear button: it empties the composer in one go — the prompt text
     * and every attached picture.
     *
     * It only shows up when there is something to clear. An empty composer
     * with a "clear" button in the corner is just noise.
     *
     * The button is always rendered and hidden with a class instead of
     * being conditionally rendered: typing does not rebuild the whole
     * bar (that would steal the caret), so the button's visibility has to
     * be toggled in place.
     */
    function renderClearButton() {
        const hidden = !hasClearableContent();
        return '<button class="ai-input-bar__prompt-clear-btn' +
            (hidden ? ' ai-input-bar__prompt-clear-btn--hidden' : '') +
            '" id="aibClearBtn" type="button" ' +
            'aria-label="清空输入内容" title="清空输入内容"' +
            (STATE.sending ? ' disabled' : '') + '>' +
            svg('x', 16) + '</button>';
    }

    /**
     * Should the clear button be on screen?
     *
     * Only the *text* counts. The button's own label says 「清空输入内容」 —
     * it clears the words in the box. The attached pictures have their own
     * remove button on every thumbnail, so they do not need this one, and
     * letting them trigger it made the button appear in a composer that
     * looks empty: the picture strip is not text, and a box with nothing
     * typed into it should not offer to clear its content.
     */
    function hasClearableContent() {
        return Boolean(String(STATE.prompt || '').trim());
    }

    /**
     * Show or hide the clear button without rebuilding the bar.
     *
     * The button lives in the corner stack above the 我的提示词 button.
     * Hiding it must not leave a gap behind — the stack is a column, so an
     * invisible-but-present button would push the 我的提示词 button
     * down out of the composer's top-right corner. The hidden button is
     * taken out of the flow entirely, so the button below it moves up into
     * the corner the moment there is nothing to clear.
     */
    function syncClearButton() {
        const btn = el('aibClearBtn');
        if (!btn) return;
        btn.classList.toggle('ai-input-bar__prompt-clear-btn--hidden', !hasClearableContent());
        btn.disabled = Boolean(STATE.sending);
    }

    /* ── The @ reference menu ───────────────────────────────────────────
     *
     * Typing `@` opens a small menu of the pictures that are attached to
     * the composer; picking one writes its reference marker at the caret.
     *
     * `@` is a printable character, so the trigger cannot live in `keydown`
     * — preventing the default there would swallow the `@` itself. The menu
     * is therefore opened from the `input` handler, and `keydown` only
     * handles the navigation keys while the menu is open.
     *
     * The panel follows the same lifecycle as the `/` suggestion panel: the
     * markup is produced by `renderRefMenu()` during `render()`, and every
     * later update swaps `panel.outerHTML` instead of re-rendering the bar
     * (a full `render()` would tear the panel down and collapse the text
     * selection).
     */

    /**
     * The `@` the user just typed, together with the text that follows it.
     *
     * The `@` has to start a word — right after whitespace, at the very
     * beginning, or after a CJK punctuation mark — so an email address
     * (`a@b.com`) never opens the menu.
     */
    function findAtQuery(text, caret) {
        const value = String(text || '');
        const pos = caret == null ? value.length : Math.max(0, Math.min(caret, value.length));
        const before = value.slice(0, pos);
        const at = before.lastIndexOf('@');
        if (at < 0) return null;
        // The `@` must not be part of a word.
        const prev = at > 0 ? before[at - 1] : '';
        if (prev && !/[\s\u3000-\u303f\uff00-\uffef]/.test(prev)) return null;
        // No whitespace between the `@` and the caret, otherwise the `@`
        // belongs to an earlier word.
        const query = before.slice(at + 1);
        if (/\s/.test(query)) return null;
        return { start: at, end: pos, query: query };
    }

    /**
     * The attached pictures that match the typed query.
     *
     * The query matches the file name or the picture's number, so `@2`
     * jumps straight to the second picture and `@chair` finds a picture
     * called `chair.png`.
     *
     * The empty slots are skipped — a slot without a picture cannot be
     * referred to. The number that is shown is the *slot* number, so the
     * "图二" the user wrote still points at the same picture.
     *
     * @param {string} query what the user typed after the `@`
     * @param {Array} refs the slots
     */
    function refMenuItems(query, refs) {
        const list = refs || STATE.refs;
        const needle = String(query || '').trim().toLowerCase();
        return (list || [])
            // The empty slots are not offered.
            .map((ref, index) => ({ ref: ref, index: index }))
            .filter((item) => Boolean(item.ref))
            .filter((item) => {
                if (!needle) return true;
                // A number picks exactly that picture — it is the reference
                // number, not a fragment of a file name.
                if (/^\d+$/.test(needle)) return needle === String(item.index + 1);
                const name = String(item.ref.name || '').toLowerCase();
                return name.indexOf(needle) !== -1;
            });
    }


    /* ── StyleKit @ mentions ───────────────────────────────────────── */
    function ensureStylesLoaded(force) {
        const now = Date.now();
        if (!force && STATE.stylesLoadedAt && now - STATE.stylesLoadedAt < 30000) return Promise.resolve(STATE.styles);
        return fetch('/api/styles?limit=200').then((r) => r.json()).then((j) => {
            STATE.styles = (j && j.styles) || [];
            STATE.stylesLoadedAt = now;
            return STATE.styles;
        }).catch(() => STATE.styles || []);
    }
    // 风格登记：风格参考图不进 STATE.refs（不占图一图二），单独记录在 attachedStyles，
    // 发送时作为 styleRefs 独立字段提交，服务端排在用户图后面。
    function syncAttachedStylesFromPrompt(text) {
        const value = String(text == null ? STATE.prompt : text || '');
        const next = [];
        (STATE.styles || []).forEach((st) => {
            if (st && st.name && value.indexOf('@' + st.name) >= 0) next.push(st);
        });
        STATE.attachedStyles = next;
        return next;
    }
    function setAttachedStyle(style) {
        if (!style || !style.name) return;
        syncAttachedStylesFromPrompt(STATE.prompt || '');
        if (!STATE.attachedStyles.some((s) => s.name === style.name)) STATE.attachedStyles.push(style);
    }
    function attachedStyleRefsPayload() {
        syncAttachedStylesFromPrompt(STATE.prompt || '');
        const seen = new Set();
        const out = [];
        (STATE.attachedStyles || []).forEach((st) => {
            const refs = (st.references || []).filter((r) => r && r.imageId != null && r.imageId !== '');
            if (!refs.length) return;
            const key = String(st.name || '');
            // 只登记风格名+id，参考图由服务端按风格库现行数据展开（防前端缓存过期图）
            if (seen.has(key)) return;
            seen.add(key);
            out.push({ name: key, id: String(st.id || ''), refs: refs.map((r) => ({ kind: 'id', value: String(r.imageId) })) });
        });
        return out;
    }
    function styleMenuItems(query) {
        const needle = String(query || '').trim().toLowerCase();
        return (STATE.styles || []).filter((st) => !st.archived).filter((st) => {
            if (!needle) return true;
            return String(st.name || '').toLowerCase().indexOf(needle) !== -1
                || String(st.category || '').toLowerCase().indexOf(needle) !== -1;
        });
    }
    function stripOtherStyleMentions(text) {
        let out = String(text || '');
        (STATE.styles || []).slice().sort((a, b) => String(b.name || '').length - String(a.name || '').length)
            .forEach((st) => { if (st.name) out = out.split('@' + st.name).join(''); });
        return out;
    }
    function insertStyleMention(name) {
        const prompt = el('aibPrompt'); if (!prompt || !name) return;
        const st = (STATE.styles || []).find((x) => x.name === name) || {};
        let instruction = String(st.instruction || '').trim();
        if (!instruction) {
            const g = st.guidelines || {};
            instruction = String(g.instruction || '').trim();
        }
        const start = prompt.selectionStart == null ? prompt.value.length : prompt.selectionStart;
        const end = prompt.selectionEnd == null ? prompt.value.length : prompt.selectionEnd;
        const query = findAtQuery(prompt.value, start);
        const from = query ? query.start : start;
        const head = stripOtherStyleMentions(prompt.value.slice(0, from));
        const after = stripOtherStyleMentions(prompt.value.slice(end));
        const needsSpace = head && !/[\s\u3000-\u303f\uff00-\uffef]$/.test(head);
        // 输入栏里统一只放 @风格名；整段指令由服务端展开，风格参考图单独登记不占图槽。
        const insertText = '@' + name;
        const chunk = (needsSpace ? ' ' : '') + insertText + ' ';
        prompt.value = head + chunk + after;
        STATE.prompt = prompt.value;
        closeRefMenu();
        prompt.focus();
        const caret = head.length + chunk.length;
        try { prompt.setSelectionRange(caret, caret); } catch (_e) {}
        refreshRefChips(); renderSendState();
        setAttachedStyle(st);
        const refCount = (st.references || []).filter((r) => r && r.imageId != null && r.imageId !== '').length;
        if (refCount && typeof window.showToast === 'function') {
            window.showToast('已填入 @' + name + '，' + refCount + ' 张风格参考图单独发送，不占图一');
        }
    }
    function getPromptText() { const t = el('aibPrompt'); return t ? t.value : (STATE.prompt || ''); }

    /**
     * The @ menu panel. Shows the attached pictures with their reference
     * number so the user can tell which `[图N]` they are about to get.
     */
    function renderRefMenu() {
        if (!STATE.refMenu.open) return '';
        const items = refMenuItems(STATE.refMenu.query);

        const head = '<div class="aib-ref-menu__head">' +
            '<span>引用参考图 / 风格</span>' +
            '<span class="aib-ref-menu__hint">↑↓ 选择 · Enter 插入 · Esc 关闭</span>' +
            '</div>';
        const styleItems = styleMenuItems(STATE.refMenu.query);
        const styleHtml = styleItems.length
            ? '<div class="aib-ref-menu__styles"><div class="aib-ref-menu__head"><span>风格库 @风格名</span></div>' +
              styleItems.map((st, idx) => '<div class="aib-ref-menu__style-item' +
                (idx === STATE.styleMenu.index ? ' aib-ref-menu__style-item--highlighted' : '') +
                '" data-aib-style-index="' + idx + '" data-aib-style-name="' + esc(st.name || '') + '">' +
                '<span class="aib-ref-menu__style-name">@' + esc(st.name || '') + '</span>' +
                '<span class="aib-ref-menu__style-meta">' + esc(st.category || '') + ' · ' + esc((st.lockProfile || {}).strength || '') + '</span></div>').join('') + '</div>'
            : '';
        if (!refCount() && !styleItems.length) {
            return '<div class="aib-ref-menu" id="aibRefMenu">' + head +
                '<div class="aib-ref-menu__empty">输入栏还没有图片，先上传参考图；也可以输入 @ 搜索风格</div>' +
                '</div>';
        }
        if (!refCount()) {
            return '<div class="aib-ref-menu" id="aibRefMenu">' + head + styleHtml + '</div>';
        }

        const cells = items.map((item) => {
            const number = item.index + 1;
            const highlighted = item.index === STATE.refMenu.index;
            return '<div class="aib-ref-menu__item' +
                (highlighted ? ' aib-ref-menu__item--highlighted' : '') +
                '" data-aib-ref-index="' + item.index + '"' +
                ' title="' + esc(item.ref.name || ('参考图 ' + number)) + '">' +
                '<img src="' + esc(item.ref.url) + '" alt="">' +
                '<span class="aib-ref-menu__index">' + number + '</span>' +
                '<span class="aib-ref-menu__name">' +
                esc(item.ref.name || ('参考图 ' + number)) + '</span>' +
                '</div>';
        }).join('');

        const empty = items.length ? '' :
            '<div class="aib-ref-menu__empty">没有匹配的图片</div>';

        return '<div class="aib-ref-menu" id="aibRefMenu">' + head +
            '<div class="aib-ref-menu__grid">' + cells + '</div>' + empty + styleHtml +
            '</div>';
    }

    /**
     * Update the open menu in place. Mirrors `refreshSuggestions()`: only the
     * panel is swapped, the bar is left alone so the caret survives.
     */
    function refreshRefMenu() {
        const panel = el('aibRefMenu');
        if (!panel) {
            if (STATE.refMenu.open) render();
            return;
        }
        const fresh = renderRefMenu();
        if (fresh) {
            panel.outerHTML = fresh;
        } else {
            panel.remove();
        }
        const freshPanel = el('aibRefMenu');
        if (freshPanel) {
            const active = freshPanel.querySelector('.aib-ref-menu__item--highlighted, .aib-ref-menu__style-item--highlighted');
            if (active && active.scrollIntoView) {
                active.scrollIntoView({ block: 'nearest' });
            }
        }
    }

    /**
     * Open (or keep open) the menu for the `@` the user typed.
     */
    function openRefMenu(query) {
        STATE.refMenu.open = true;
        STATE.refMenu.query = query || '';
        STATE.styleMenu.index = -1;
        const items = refMenuItems(STATE.refMenu.query);
        STATE.refMenu.index = items.length ? items[0].index : -1;
        refreshRefMenu();
        ensureStylesLoaded().then(() => { if (STATE.refMenu.open) refreshRefMenu(); });
    }

    function closeRefMenu() {
        if (!STATE.refMenu.open) return;
        STATE.refMenu.open = false;
        STATE.refMenu.query = '';
        STATE.refMenu.index = -1;
        if (STATE.styleMenu) { STATE.styleMenu.open = false; STATE.styleMenu.index = -1; }
        refreshRefMenu();
    }

    /**
     * Move the highlight inside the @ menu, wrapping at both ends.
     */
    function moveRefMenuHighlight(step) {
        const items = refMenuItems(STATE.refMenu.query);
        const styles = styleMenuItems(STATE.refMenu.query);
        const total = items.length + styles.length;
        if (!total) return;
        const styleHi = STATE.styleMenu.index >= 0;
        if (step > 0) {
            if (styleHi) {
                if (STATE.styleMenu.index + 1 < styles.length) STATE.styleMenu.index += 1;
                else { STATE.styleMenu.index = -1; STATE.refMenu.index = items.length ? items[0].index : -1; }
            } else {
                const pos = items.findIndex((item) => item.index === STATE.refMenu.index);
                if (pos >= 0 && pos + 1 < items.length) STATE.refMenu.index = items[pos + 1].index;
                else if (styles.length) { STATE.styleMenu.index = 0; }
                else if (items.length) STATE.refMenu.index = items[0].index;
            }
        } else {
            if (styleHi) {
                if (STATE.styleMenu.index > 0) STATE.styleMenu.index -= 1;
                else { STATE.styleMenu.index = -1; STATE.refMenu.index = items.length ? items[items.length - 1].index : -1; }
            } else {
                const pos = items.findIndex((item) => item.index === STATE.refMenu.index);
                if (pos > 0) STATE.refMenu.index = items[pos - 1].index;
                else if (styles.length) { STATE.styleMenu.index = styles.length - 1; }
                else if (items.length) STATE.refMenu.index = items[items.length - 1].index;
            }
        }
        refreshRefMenu();
    }

    /**
     * Write the reference marker of a picture at the caret.
     *
     * The text is edited in place instead of going through `render()`: a full
     * re-render would reset the selection, and the user is in the middle of
     * typing.
     */
    function insertRefMarker(index) {
        const prompt = el('aibPrompt');
        if (!prompt) return;
        const target = Number(index);
        // The number is the *slot* number, so the slot is what is checked.
        // An empty slot has no picture to point at.
        if (!Number.isFinite(target) || target < 0 || target >= slotCount()) return;
        if (!STATE.refs[target]) return;

        const marker = refMarkerText(target);
        const start = prompt.selectionStart == null ? prompt.value.length : prompt.selectionStart;
        const end = prompt.selectionEnd == null ? prompt.value.length : prompt.selectionEnd;
        const after = prompt.value.slice(end);

        // The `@…` query the user typed is replaced by the marker.
        const query = findAtQuery(prompt.value, start);
        const from = query ? query.start : start;
        const head = prompt.value.slice(0, from);

        // Keep the marker on its own when it follows other content.
        const needsSpace = head && !/[\s\u3000-\u303f\uff00-\uffef]$/.test(head);
        const chunk = (needsSpace ? ' ' : '') + marker;

        prompt.value = head + chunk + after;
        STATE.prompt = prompt.value;

        closeRefMenu();
        const caret = head.length + chunk.length;
        prompt.focus();
        try { prompt.setSelectionRange(caret, caret); } catch (_e) { /* noop */ }
        // The new marker becomes a chip right away.
        refreshRefChips();
        renderSendState();
    }

    /**
     * Select the marker of a reference picture in the textarea.
     *
     * Clicking the inline chip puts the caret on the `[图N]` it stands for, so
     * the user can retype or delete the reference. OpenTu selects the whole
     * original token for the same reason
     * (CanvasAssociationHighlight.tsx:126-157).
     *
     * @param {number} index zero-based index into `STATE.refs`
     */
    function selectRefMarker(index) {
        const prompt = el('aibPrompt');
        if (!prompt) return;
        const target = Number(index);
        if (!Number.isFinite(target) || target < 0 || target >= slotCount()) return;

        const marker = refMarkerText(target);
        const text = prompt.value;
        // The first marker of that picture wins — the numbers are unique per
        // picture, so there can only be one.
        const at = text.indexOf(marker);
        if (at < 0) return;

        // The selection has to be set *after* the focus.
        //
        // Focusing the composer runs its focus handler, which re-renders the
        // bar: the freshly rendered textarea is swapped for the node the
        // user was typing in, and that swap collapses the selection.
        // Setting it first would therefore be lost.
        prompt.focus();
        const apply = () => {
            // The node may have been swapped by the re-render, so the
            // textarea is looked up again instead of trusting the reference.
            const ta = el('aibPrompt');
            if (!ta) return;
            try { ta.setSelectionRange(at, at + marker.length); } catch (_e) { /* noop */ }
        };
        // The focus handler's re-render is synchronous, so the swap has
        // already happened — the selection is applied right away and again
        // on the next frame, once the browser has settled.
        apply();
        window.requestAnimationFrame(apply);
    }

    /**
     * OpenTu's PromptHistoryPopover trigger: a "more" button that opens the
     * 我的提示词 panel on click and on hover (150ms in / 200ms out).
     */
    function renderHistoryTrigger() {
        return '<div class="prompt-history-popover">' +
            '<div class="prompt-history-popover__actions">' +
            // The clear button sits on top of the 我的提示词 button. Both
            // live in the same vertical stack, in the composer's top-right
            // corner, so they line up as one column of controls.
            //
            // The clear button is only on screen while there is text to
            // clear, and a hidden button leaves no gap behind — so the
            // 我的提示词 button below it sits in the corner itself
            // whenever the composer is empty.
            renderClearButton() +
            '<button class="prompt-history-popover__trigger" id="aibHistoryBtn" type="button" ' +
            'aria-label="我的提示词" aria-expanded="' + (STATE.promptPopoverOpen ? 'true' : 'false') + '">' +
            svg('more', 16) + '</button>' +
            '</div></div>';
    }

    /**
     * The 我的提示词 panel — the ACTUM-style popover: a title bar with a
     * count, a segmented 历史提示词 / 我的收藏 switch, a permanent search
     * box, the prompt rows and a footer hint.
     *
     * The rows are laid out with a hard left/right split: the text column
     * takes the remaining width (`min-width: 0`, so it truncates instead of
     * pushing the meta column out of the panel) and the meta column is a
     * fixed, never-shrinking slot. Nothing can overlap.
     */
    function renderPromptPopover() {
        if (!STATE.promptPopoverOpen) return '';
        const items = promptPopoverItems();
        const rows = renderPromptRows(items);

        // The group switcher — a segmented control in a grey track, with the
        // active group on a white pill (ACTUM / OpenTu PromptHistoryPopover).
        const tab = (key, label, count, activeClass) =>
            '<button type="button" class="prompt-panel-tab' +
            (STATE.promptTab === key ? ' prompt-panel-tab--active' : '') +
            '" data-aib-tab="' + key + '">' +
            '<span class="prompt-panel-tab__label">' + label + '</span>' +
            '<span class="prompt-panel-tab__count ' + (activeClass || '') + '">' + count + '</span>' +
            '</button>';

        return '<div class="prompt-history-popover__panel-wrapper" id="aibPromptPopover">' +
            '<div class="prompt-list-panel">' +

            // ── 1. 标题栏
            '<div class="prompt-list-panel__header">' +
            '<div class="prompt-list-panel__heading">' +
            '<button type="button" class="prompt-list-panel__title prompt-list-panel__title-button" ' +
            'id="aibMyPromptsBtn" title="打开我的提示词">我的提示词</button>' +
            '<span class="prompt-list-panel__count">' + items.length + '</span>' +
            '</div>' +
            '<div class="prompt-list-panel__heading-actions">' +
            (STATE.promptTab === 'history' && items.length
                ? '<button type="button" class="prompt-list-panel__clear" data-aib-clear-history>' +
                  '清空</button>'
                : '') +
            '<button type="button" class="prompt-list-panel__close" data-aib-close-popover ' +
            'aria-label="关闭" title="关闭">' + svg('close', 14) + '</button>' +
            '</div>' +
            '</div>' +

            // ── 2. 分段切换
            '<div class="prompt-panel-tabs">' +
            tab('history', '历史提示词', historyCount()) +
            tab('favorite', '我的收藏', favoriteCount(), 'prompt-panel-tab__count--fav') +
            '</div>' +

            // ── 3. 常驻搜索框
            '<div class="prompt-panel-search">' +
            svg('search', 14) +
            '<input type="text" class="prompt-panel-search__input" id="aibPromptSearch" ' +
            'value="' + esc(STATE.promptSearch) + '" ' +
            'placeholder="搜索历史或收藏的提示词..." autocomplete="off" />' +
            (STATE.promptSearch
                ? '<button type="button" class="prompt-panel-search__clear" data-aib-clear-search ' +
                  'aria-label="清除搜索" title="清除搜索">' + svg('close', 12) + '</button>'
                : '') +
            '</div>' +

            // ── 4. 列表
            '<div class="prompt-list-panel__list" id="aibPromptList">' + rows + '</div>' +

            // ── 5. 底部提示
            '<div class="prompt-list-panel__footer">' +
            '<span class="prompt-list-panel__hint">' + svg('cornerDownLeft', 12) +
            '点击词条填入输入框</span>' +
            '<span class="prompt-list-panel__hint">悬停展开全文与操作</span>' +
            '</div>' +
            '</div></div>';
    }

    /**
     * The rows of the list — shared by the initial render and the
     * incremental repaint that follows a search.
     */
    function renderPromptRows(items) {
        const list = filterPromptItems(items);
        if (!list.length) {
            const searching = !!STATE.promptSearch.trim();
            const icon = searching ? 'search' : (STATE.promptTab === 'favorite' ? 'heart' : 'history');
            const title = searching
                ? '未找到匹配的提示词'
                : (STATE.promptTab === 'favorite' ? '暂无收藏的提示词' : '暂无历史提示词');
            const hint = searching
                ? '请尝试更换其他搜索关键词'
                : (STATE.promptTab === 'favorite'
                    ? '悬停在历史提示词上点击爱心即可收藏'
                    : '发送过的生图指令会自动保存在这里');
            return '<div class="prompt-list-panel__empty">' +
                '<div class="prompt-list-panel__empty-icon">' + svg(icon, 16) + '</div>' +
                '<div class="prompt-list-panel__empty-title">' + title + '</div>' +
                '<div class="prompt-list-panel__empty-hint">' + hint + '</div>' +
                '</div>';
        }
        return list.map((item) => {
            const favorite = !!item.favorite;
            // The timestamp. The favourite state is carried by the heart
            // button itself, so it is not repeated here.
            const meta = '<span class="prompt-row__time">' +
                esc(formatPromptTime(item.createdAt)) + '</span>';
            // The action group — revealed on hover, in place of the time.
            const actions = '<span class="prompt-row__actions">' +
                '<button type="button" class="prompt-row__action' +
                (favorite ? ' prompt-row__action--fav is-on' : '') +
                '" data-aib-fav="' + esc(item.content) + '" ' +
                'aria-label="' + (favorite ? '取消收藏' : '收藏') + '" ' +
                'title="' + (favorite ? '取消收藏' : '收藏') + '">' +
                svg('heart', 13) + '</button>' +
                '<button type="button" class="prompt-row__action" data-aib-copy="' + esc(item.content) + '" ' +
                'aria-label="复制提示词" title="复制提示词">' +
                svg('copy', 13) + '</button>' +
                '<button type="button" class="prompt-row__action prompt-row__action--delete" ' +
                'data-aib-del-history="' + esc(item.content) + '" aria-label="删除" title="删除该条记录">' +
                svg('trash', 13) + '</button>' +
                '</span>';
            // A saved scheme has a name and a cover. The name is what the
            // row shows; the wording is what the hover card shows in full.
            const title = String(item.title || '').trim();
            const cover = String(item.cover || '');
            const coverHtml = cover
                ? '<span class="prompt-row__cover">' +
                  '<img src="' + esc(cover) + '" alt="" loading="lazy" /></span>'
                : '';
            const textHtml = title
                ? '<span class="prompt-row__text prompt-row__text--titled" ' +
                  'title="' + esc(item.content) + '">' + esc(title) + '</span>' +
                  '<span class="prompt-row__preview" title="' + esc(item.content) + '">' +
                  esc(formatPromptText(item.content)) + '</span>'
                : '<span class="prompt-row__text" title="' + esc(item.content) + '">' +
                  formatPromptText(item.content) + '</span>';
            return '<div class="prompt-row" data-aib-prompt="' + esc(item.content) + '"' +
                (title ? ' data-aib-prompt-title="' + esc(title) + '"' : '') +
                (cover ? ' data-aib-prompt-cover="' + esc(cover) + '"' : '') + '>' +
                '<div class="prompt-row__main">' +
                coverHtml + textHtml +
                '</div>' +
                '<div class="prompt-row__side">' +
                '<span class="prompt-row__meta">' + meta + '</span>' +
                actions +
                '</div>' +
                '</div>';
        }).join('');
    }

    /**
     * Render the `[图N]` / `[图片N]` markers of a prompt as plain text.
     *
     * The markers are part of the prompt, so they read like the rest of
     * the sentence — no capsule, no icon. The brackets are kept as they
     * are, so the text matches what the user actually typed.
     */
    function formatPromptText(text) {
        return esc(text);
    }

    /** A relative timestamp for a prompt row. */
    function formatPromptTime(timestamp) {
        if (!timestamp) return '';
        const then = new Date(timestamp);
        if (isNaN(then.getTime())) return '';
        const now = new Date();
        const diff = now.getTime() - then.getTime();
        if (diff < 0) diff = 0;
        if (diff < 60000) return '刚刚';
        if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
        if (diff < 86400000 && then.getDate() === now.getDate()) {
            return Math.floor(diff / 3600000) + ' 小时前';
        }
        const md = (then.getMonth() + 1) + '月' + then.getDate() + '日';
        if (then.getFullYear() !== now.getFullYear()) return then.getFullYear() + '/' + md;
        return md;
    }

    /** The rows the panel shows, filtered by the search box.
     *
     * 「历史提示词」 — everything the user has typed, for the current
     * generation type.
     * 「我的收藏」   — only the starred ones, whatever type they are.
     */
    function promptPopoverItems() {
        const store = promptStore();
        const seen = new Set();
        const items = [];

        if (STATE.promptTab === 'favorite') {
            // The favorites are not filtered by type — a prompt the user
            // starred is a prompt they want to find again, whatever the
            // current generation type is.
            //
            // 已归档的提示词不在这里 —— 归档就是把它收起来，只有工作区
            // 面板的「已归档」里还找得到它。
            //
            // A saved scheme brings its name and its cover along — the
            // workspace's 「提示词」 panel shows the same things, and the
            // hover card puts the cover on top of the wording.
            const favorites = store
                ? (typeof store.activeFavorites === 'function'
                    ? store.activeFavorites()
                    : store.favorites())
                : [];
            favorites.forEach((record) => {
                if (!record.content || seen.has(record.content)) return;
                seen.add(record.content);
                items.push({
                    id: record.id,
                    content: record.content,
                    title: record.title || '',
                    cover: record.cover || '',
                    source: 'favorite',
                    favorite: true,
                    pinned: record.pinned,
                    modelType: record.category,
                    createdAt: record.createdAt,
                });
            });
            return items;
        }

        // OpenTu merges the user's own prompts (pinned first) with the
        // default presets for the current generation type. The presets are
        // gone — the panel only lists what the user actually sent.
        const own = store
            ? store.list(STATE.type).map((record) => ({
                id: record.id,
                content: record.content,
                title: record.title || '',
                cover: record.cover || '',
                source: 'history',
                favorite: record.favorite,
                pinned: record.pinned,
                modelType: record.category,
                createdAt: record.createdAt,
            }))
            : STATE.pinned.concat(STATE.history).map((content) => ({
                id: content, content: content, source: 'history',
                favorite: false, pinned: isPinned(content), modelType: STATE.type,
                createdAt: 0,
            }));

        own.forEach((item) => {
            if (!item.content || seen.has(item.content)) return;
            seen.add(item.content);
            items.push(item);
        });
        return items;
    }

    /** The items of the active group that match the search box. */
    function filterPromptItems(items) {
        const keyword = String(STATE.promptSearch || '').trim().toLowerCase();
        if (!keyword) return items;
        return items.filter((item) =>
            String(item.content || '').toLowerCase().includes(keyword));
    }

    /** How many prompts the 「历史提示词」 group holds. */
    function historyCount() {
        const store = promptStore();
        if (!store) return STATE.history.length;
        return store.list(STATE.type).length;
    }

    /** How many prompts the 「我的收藏」 group holds. */
    function favoriteCount() {
        const store = promptStore();
        if (!store) return 0;
        if (typeof store.activeFavorites === 'function') {
            return store.activeFavorites().length;
        }
        return store.favorites().length;
    }

    /** Is this prompt a favorite? */
    function isFavorite(text) {
        const store = promptStore();
        if (!store) return false;
        return store.isFavorite(text);
    }

    /** OpenTu's PromptHistoryPopover → "我的提示词" tool window. */
    function openPromptManager() {
        const manager = window.MagpiePromptManager;
        if (!manager || typeof manager.open !== 'function') return;
        manager.open({ category: STATE.type });
    }

    function renderSuggestions() {
        const groups = suggestionGroups();
        if (!groups.history.length) return '';

        const rows = groups.history.map((text) => {
            const index = groups.all.indexOf(text);
            return '<div class="prompt-suggestion-panel__item' +
                (index === STATE.suggestionIndex ?
                    ' prompt-suggestion-panel__item--highlighted' : '') +
                '" data-aib-prompt="' + esc(text) + '" data-aib-source="history">' +
                '<span class="prompt-suggestion-panel__item-text">' + esc(text) + '</span>' +
                '<button class="prompt-suggestion-panel__item-delete" data-aib-del-history="' +
                esc(text) + '" type="button" aria-label="删除">×</button>' +
                '</div>';
        }).join('');

        return '<div class="prompt-suggestion-panel" id="aibSuggestionPanel">' +
            '<div class="prompt-suggestion-panel__content">' +
            '<div class="prompt-suggestion-panel__section">' +
            '<div class="prompt-suggestion-panel__section-header">' + svg('history', 14) +
            '<span>历史记录</span></div>' + rows + '</div>' +
            '</div></div>';
    }

    /**
     * Build the filtered suggestion group (the user's own history) and keep
     * ``STATE.suggestionIndex`` inside the list.
     */
    function suggestionGroups() {
        const keyword = STATE.prompt.trim().toLowerCase();
        const history = STATE.history.filter((item) =>
            keyword && item.toLowerCase() !== keyword && item.toLowerCase().includes(keyword));
        const all = history;
        if (STATE.suggestionIndex >= all.length || STATE.suggestionIndex < 0) {
            STATE.suggestionIndex = all.length ? 0 : -1;
        }
        return { history: history, all: all };
    }

    /* ── Event binding ───────────────────────────────────────────────── */

    /**
     * OpenTu PromptHistoryPopover: the trigger opens the panel on click, and
     * also on hover after 150ms; leaving hides it after 200ms so the pointer
     * can travel into the panel (PromptHistoryPopover.tsx:153-185).
     */
    function bindPromptPopoverTrigger() {
        const trigger = el('aibHistoryBtn');
        if (!trigger) return;

        trigger.addEventListener('mouseenter', () => {
            if (STATE._popoverLeaveTimer) {
                window.clearTimeout(STATE._popoverLeaveTimer);
                STATE._popoverLeaveTimer = null;
            }
            if (STATE._popoverHoverTimer) return;
            STATE._popoverHoverTimer = window.setTimeout(() => {
                STATE._popoverHoverTimer = null;
                if (STATE.promptPopoverOpen) return;
                STATE.promptPopoverOpen = true;
                render();
            }, 150);
        });
        trigger.addEventListener('mouseleave', () => {
            if (STATE._popoverHoverTimer) {
                window.clearTimeout(STATE._popoverHoverTimer);
                STATE._popoverHoverTimer = null;
            }
            if (STATE._popoverLeaveTimer) return;
            STATE._popoverLeaveTimer = window.setTimeout(() => {
                STATE._popoverLeaveTimer = null;
                if (!STATE.promptPopoverOpen) return;
                STATE.promptPopoverOpen = false;
                render();
            }, 200);
        });
        trigger.addEventListener('click', (event) => {
            event.stopPropagation();
            if (STATE._popoverHoverTimer) {
                window.clearTimeout(STATE._popoverHoverTimer);
                STATE._popoverHoverTimer = null;
            }
            if (STATE._popoverLeaveTimer) {
                window.clearTimeout(STATE._popoverLeaveTimer);
                STATE._popoverLeaveTimer = null;
            }
            STATE.promptPopoverOpen = !STATE.promptPopoverOpen;
            render();
        });

        // Clicking outside dismisses the popover.
        if (!STATE._popoverDismissBound) {
            STATE._popoverDismissBound = true;
            document.addEventListener('mousedown', (event) => {
                if (!STATE.promptPopoverOpen) return;
                if (event.target.closest('#aibHistoryBtn')) return;
                if (event.target.closest('#aibPromptPopover')) return;
                STATE.promptPopoverOpen = false;
                render();
            });
        }
    }

    /**
     * Keep the highlight layer glued to the textarea.
     *
     * The layer paints the chips *over* the `[图N]` markers, so it has to
     * match the textarea's box, its padding and its scroll position — down to
     * the pixel. `clientWidth` (not `offsetWidth`) is the right measure: it
     * excludes the scrollbar, which is what the textarea's own text is laid
     * out against.
     */
    function syncRefHighlight() {
        const layer = el('aibRefChips');
        const prompt = el('aibPrompt');
        if (!layer || !prompt) return;
        const cs = window.getComputedStyle(prompt);
        layer.style.width = prompt.clientWidth + 'px';
        layer.style.height = prompt.clientHeight + 'px';
        // The padding is copied so the text in the layer starts at exactly
        // the same place as the text in the textarea.
        layer.style.padding = cs.padding;
        layer.style.fontSize = cs.fontSize;
        layer.style.lineHeight = cs.lineHeight;
        layer.style.fontFamily = cs.fontFamily;
        layer.style.letterSpacing = cs.letterSpacing;
        layer.scrollTop = prompt.scrollTop;
    }

    /**
     * The height a reference chip needs.
     *
     * The chip is drawn over the marker, and it is taller than a line of
     * text. Without extra room it would cover the text above and below it,
     * so the line height is widened while a chip is on screen.
     */
    const REF_CHIP_HEIGHT = 34;

    /**
     * Widen the line height while a reference chip is on screen.
     *
     * The chip is 40px tall and the text is laid out on a 22.5px line. The
     * chip is centred on the marker, so it needs (40 - 22.5) / 2 extra
     * pixels above and below the line. The line height is raised to the
     * chip's height, which gives every line enough room.
     *
     * Both the textarea and the highlight layer have to agree on the line
     * height, or the chips drift away from their markers.
     */
    function syncRefLineHeight() {
        const prompt = el('aibPrompt');
        if (!prompt) return;
        const base = prompt.dataset.aibBaseLineHeight || '';
        if (!base) {
            const cs = window.getComputedStyle(prompt);
            prompt.dataset.aibBaseLineHeight = cs.lineHeight;
        }
        const hasChip = document.querySelectorAll('.aib-ref-chip').length > 0;
        const height = hasChip ? REF_CHIP_HEIGHT + 4 : '';
        prompt.style.lineHeight = height ? height + 'px' : '';
        const layer = el('aibRefChips');
        if (layer) layer.style.lineHeight = height ? height + 'px' : '';
        // The box is sized in CSS (min-height / max-height), and the CSS can
        // only know how tall a line is if the real line height is published
        // to it. Without this the chip's taller line (38px) was clamped by a
        // box that was still sized for the base line (22.5px) — the text was
        // squeezed together and the chip was cut off.
        //
        // The variable lives on the bar, so the CSS picks it up for the
        // textarea and for the highlight layer alike.
        const bar = el('aibBar');
        if (bar) {
            if (height) bar.style.setProperty('--aib-line-height', height + 'px');
            else bar.style.removeProperty('--aib-line-height');
        }
    }

    function bind(host) {
        const prompt = el('aibPrompt');
        if (prompt && !prompt.dataset.aibBound) {
            // The textarea node survives re-renders (see render()), so it is
            // bound exactly once.
            prompt.dataset.aibBound = '1';
            prompt.addEventListener('input', (event) => {
                STATE.prompt = prompt.value;
                autoGrow();
                // The reference chips follow the text, so they are repainted
                // on their own — a full re-render would steal the caret.
                refreshRefChips();
                // The ghost completion follows the text the same way.
                refreshGhost();
                // The suggestion panel filters live; only rebuild it, not the bar.
                if (STATE.suggestionVisible) refreshSuggestions();
                // A paste and a keystroke arrive as the same `input` event,
                // but they mean different things for the reference markers:
                // an `@图1` the user *typed* is the query of the reference
                // menu and has to stay untouched, while an `@图1` that was
                // *pasted* is prose and has to become a reference.
                //
                // `inputType` tells the two apart. `insertFromPaste` is the
                // plain paste; `insertFromPasteAsQuotation` and
                // `insertFromPasteInto` are the other ways a browser can
                // report a paste. A paste that went through an IME arrives
                // as `insertCompositionText` instead, and that one is
                // covered by the `paste` listener below.
                const pasted = isPasteInputType(event && event.inputType);
                handlePromptInput(pasted);
                renderSendState();
                // The clear button appears as soon as there is something to
                // clear. It is toggled in place: rebuilding the bar here
                // would steal the caret from the textarea.
                syncClearButton();
            });
            prompt.addEventListener('focus', () => {
                /* Clicking back into the box after 「清空输入内容」 counts as
                   a fresh start: the composer expands again like it does for
                   any other focus. Only the focus that the clear itself left
                   behind stays collapsed. */
                STATE.justCleared = false;
                if (STATE.focused) return;
                STATE.focused = true;
                render();
            });
            prompt.addEventListener('blur', () => {
                // Delay so a click on the suggestion panel still registers.
                window.setTimeout(() => {
                    if (document.activeElement === el('aibPrompt')) return;
                    STATE.focused = false;
                    STATE.suggestionVisible = false;
                    render();
                }, 160);
            });
            prompt.addEventListener('keydown', onPromptKeyDown);
            // The IME composition has its own lifecycle, and it is the only
            // reliable way to learn that the composition is over.
            //
            // `keydown` cannot do it: the key event that ends a composition
            // does not always arrive (some IMEs commit the text without
            // one), and the flag would stay `true` for the rest of the
            // session — every later rewrite of the prompt would be skipped,
            // so a pasted "图1" would never turn into a reference.
            prompt.addEventListener('compositionstart', () => {
                STATE.composing = true;
            });
            prompt.addEventListener('compositionend', () => {
                STATE.composing = false;
                // The committed text is in the textarea by now, and the
                // `input` event that came with the composition was skipped
                // (the text was still being assembled then). Now that the
                // text is final, the references in it can be rewritten.
                handlePromptInput();
            });
            // The highlight layer tracks the textarea's scroll position, so
            // the chips stay on their markers while the text scrolls.
            prompt.addEventListener('scroll', () => {
                syncRefHighlight();
                const ghost = el('aibGhost');
                if (ghost) syncGhostBox(ghost, prompt);
            }, { passive: true });
            // The textarea can be resized from the outside (the long-text
            // toggle, the window), and the layer has to follow.
            if (typeof window.ResizeObserver !== 'undefined') {
                const observer = new window.ResizeObserver(() => syncRefHighlight());
                observer.observe(prompt);
            }
            // OpenTu handleInputUntrustedInsertion: pasted images become
            // references. gallery.js's global paste handler bails out inside a
            // textarea, so the composer has to handle it itself.
            prompt.addEventListener('paste', (event) => {
                const files = pastedImageFiles(event.clipboardData);
                if (!files.length) return;
                event.preventDefault();
                handleFiles(files);
            });
        }

        host.querySelectorAll('[data-aib-remove-ref]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                // OpenTu removes the item from state and React re-renders; the
                // preview is derived from `items[index]`, so it disappears
                // with the item (SelectedContentPreview.tsx:100-107).
                // Here the DOM is rebuilt by render(), which destroys the chip
                // under the cursor — `mouseleave` would never fire, so drop
                // the preview explicitly instead of leaving it stuck.
                refPreview.hide();
                const removed = Number(btn.dataset.aibRemoveRef);
                if (!Number.isFinite(removed) || !STATE.refs[removed]) return;
                // The slot is *emptied*, not closed: the picture behind it
                // keeps its number, and the prompt is not touched at all.
                //
                // The "图一" the user wrote stays "图一" — it just has no
                // thumbnail behind it any more. Adding a picture fills the
                // free slot again, and the "图一" becomes a thumbnail once
                // more.
                STATE.refs[removed] = null;
                render();
            });
        });

        // The clear button empties the composer: the prompt text and every
        // attached picture go away at once.
        const clearBtn = el('aibClearBtn');
        if (clearBtn) {
            clearBtn.addEventListener('click', (event) => {
                event.stopPropagation();
                // The hover preview belongs to a tile that is about to
                // disappear — drop it, or it stays stuck on screen.
                refPreview.hide();
                /* The composer has to end up exactly as it was before the
                   user typed anything: one line, not the expanded box.
                   `shouldKeepExpanded()` keeps it tall while it has the
                   focus, and the caret used to be sent back into it right
                   after the clear — so the box stayed 4 rows tall with
                   nothing in it. Drop the focus (and the manual expanded
                   flag) instead, and let the box collapse. */
                const active = document.activeElement;
                if (active && typeof active.blur === 'function' && el('aibBar')
                    && el('aibBar').contains(active)) {
                    active.blur();
                }
                STATE.focused = false;
                STATE.expanded = false;
                STATE.justCleared = true;
                STATE.prompt = '';
                STATE.refs = [];
                // The suggestion and @-reference panels are open on top of
                // the text that just went away: close them too.
                STATE.suggestionVisible = false;
                STATE.refMenu.open = false;
                STATE.refMenu.query = '';
                STATE.refMenu.index = -1;
                // The long-text mode was entered because the prompt was
                // long. An empty prompt does not need it.
                STATE.longText = false;
                STATE.canExpand = false;
                render();
            });
        }

        // Clicking a picture in the @ menu inserts its reference marker.
        host.querySelectorAll('[data-aib-ref-index]').forEach((cell) => {
            if (!cell.classList.contains('aib-ref-menu__item')) return;
            cell.addEventListener('mousedown', (event) => {
                // Keep the textarea's selection — the marker is inserted at
                // the caret the user left behind.
                event.preventDefault();
                insertRefMarker(Number(cell.dataset.aibRefIndex));
            });
        });
        host.querySelectorAll('[data-aib-style-index]').forEach((cell) => {
            cell.addEventListener('mousedown', (event) => {
                event.preventDefault();
                insertStyleMention(cell.dataset.aibStyleName);
            });
        });

        // Clicking an inline chip selects its marker in the textarea, so the
        // user can retype or delete it. OpenTu does the same
        // (CanvasAssociationHighlight.tsx:126-157).
        bindRefChipClicks(host);
        // OpenTu: hovering a reference chip opens a large preview of it.
        bindRefPreview(host);

        bindSimple('aibUploadBtn', () => {
            const input = el('aibFileInput');
            if (input) input.click();
        });
        bindPromptPopoverTrigger();
        bindSimple('aibSendBtn', submit);

        const fileInput = el('aibFileInput');
        if (fileInput) {
            fileInput.addEventListener('change', () => {
                handleFiles(fileInput.files);
                fileInput.value = '';
            });
        }

        // Drag & drop onto the composer (OpenTu inputFileDropTargetProps).
        const container = host.querySelector('.ai-input-bar__container');
        if (container) {
            let depth = 0;
            container.addEventListener('dragenter', (event) => {
                if (!hasFiles(event) && !isGalleryDrag(event)) return;
                event.preventDefault();
                depth += 1;
                container.classList.add('ai-input-composer-shell--image-drag-active');
            });
            container.addEventListener('dragover', (event) => {
                if (!hasFiles(event) && !isGalleryDrag(event)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
            });
            container.addEventListener('dragleave', () => {
                depth = Math.max(0, depth - 1);
                if (depth === 0) container.classList.remove('ai-input-composer-shell--image-drag-active');
            });
            container.addEventListener('drop', (event) => {
                if (!hasFiles(event) && !isGalleryDrag(event)) return;
                // The drop is handled here, so the browser must not fall back
                // to its default action — that would paste the drag's plain
                // text (`[#id] filename`) into the prompt.
                event.preventDefault();
                event.stopPropagation();
                depth = 0;
                container.classList.remove('ai-input-composer-shell--image-drag-active');
                if (isGalleryDrag(event)) {
                    // The picture is attached by its library id, so the prompt
                    // stays untouched.
                    handleGalleryDrop(event);
                    return;
                }
                handleFiles(event.dataTransfer.files);
            });
        }

        // Dropdowns.
        bindTrigger('aibTypeBtn', buildTypeMenu);
        bindTrigger('aibModelBtn', buildModelMenu);
        bindTrigger('aibParamBtn', buildParamMenu);
        bindTrigger('aibCountBtn', buildCountMenu);

        // Hover tips.
        bindTip(el('aibUploadBtn'), '上传参考图');
        bindTip(el('aibClearBtn'), '清空输入内容');
        bindTip(el('aibHistoryBtn'), '我的提示词');
        bindTip(el('aibTypeBtn'), '生成类型 (↑↓ Tab)');
        bindTip(el('aibModelBtn'), '选择模型 (↑↓ Tab)');
        bindTip(el('aibParamBtn'), '尺寸与质量 (↑↓ Tab)');
        bindTip(el('aibCountBtn'), '生成数量 (↑↓ Tab)');
        host.querySelectorAll('[data-aib-prompt]').forEach((row) => {
            row.addEventListener('mousedown', (event) => event.preventDefault());
            row.addEventListener('mouseenter', () => {
                STATE.suggestionIndex = suggestionGroups().all.indexOf(row.dataset.aibPrompt);
                host.querySelectorAll('.prompt-suggestion-panel__item')
                    .forEach((item) => item.classList.remove('prompt-suggestion-panel__item--highlighted'));
                row.classList.add('prompt-suggestion-panel__item--highlighted');
            });
            row.addEventListener('click', () => applySuggestion(row.dataset.aibPrompt));
        });
        host.querySelectorAll('[data-aib-del-history]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                removeHistory(btn.dataset.aibDelHistory);
                refreshSuggestions();
            });
        });
    }

    // The dropdown's dismissal lives in ``generation-picker.js`` — the
    // composer and the batch canvas share ONE dropdown, so only one of them
    // may be open at a time.

    function bindSimple(id, handler) {
        const node = el(id);
        if (!node) return;
        // preventDefault keeps focus (and therefore the composer) in place.
        node.addEventListener('mousedown', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        node.addEventListener('click', (event) => {
            event.stopPropagation();
            handler();
        });
    }

    function bindTrigger(id, builder) {
        const node = el(id);
        if (!node) return;
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;
        // The wiring lives in ``generation-picker.js`` so the composer's
        // triggers and the canvas' triggers behave identically.
        picker.bindTrigger(node, builder);
    }

    function hasFiles(event) {
        const transfer = event.dataTransfer;
        if (!transfer) return false;
        if (transfer.types && Array.prototype.indexOf.call(transfer.types, 'Files') >= 0) return true;
        return !!(transfer.files && transfer.files.length);
    }

    /* ── Dragging a gallery image onto the composer ─────────────────── */

    /**
     * The gallery puts the library id of a picture on the drag payload
     * (`application/x-magpie-gallery-ref`, see gallery.js). The plain-text
     * flavour of the same drag is the `[#id] filename` reference — that one
     * is meant for chat windows, so it must never reach the prompt.
     */
    function galleryRefMime() {
        return window.MAGPIE_GALLERY_REF_MIME || 'application/x-magpie-gallery-ref';
    }

    /**
     * The library id carried by a gallery drag.
     *
     * Only readable on `drop` — the browser hides the payload during
     * `dragover` for security reasons — so this returns '' there.
     */
    function galleryDragId(event) {
        const transfer = event && event.dataTransfer;
        if (!transfer) return '';
        let id = '';
        try {
            id = transfer.getData(galleryRefMime()) || '';
        } catch (_err) {
            id = '';
        }
        return String(id || '').trim();
    }

    /**
     * True when a gallery picture is being dragged over the composer.
     *
     * The custom type is listed in `dataTransfer.types` for the whole drag,
     * so this works on `dragenter` / `dragover` as well — where `getData`
     * is still empty.
     */
    function isGalleryDrag(event) {
        const transfer = event && event.dataTransfer;
        if (!transfer || !transfer.types) return false;
        const mime = galleryRefMime();
        return Array.prototype.indexOf.call(transfer.types, mime) >= 0;
    }

    /**
     * Attach the dragged gallery picture as a reference image.
     *
     * Returns true when the drop was a gallery picture (and was handled).
     * The picture is attached by its library id, so the provider still gets
     * the original file while the prompt stays untouched.
     */
    async function handleGalleryDrop(event) {
        const id = galleryDragId(event);
        if (!id) return false;
        /* 从图库卡片拖进来的参考图属于图库操作：清掉可能残留的预览会话，
           否则下一次发送会把任务错误路由回上一张预览图。 */
        if (typeof clearPreviewEditSource === 'function') clearPreviewEditSource();
        // The card only carries the id, so the file name (the chip's tooltip)
        // has to be looked up.
        let name = '';
        let width = 0;
        let height = 0;
        try {
            const response = await fetch('/api/images/' + encodeURIComponent(id));
            if (response.ok) {
                const image = await response.json();
                name = image.filename || '';
                width = Number(image.width) || 0;
                height = Number(image.height) || 0;
            }
        } catch (_err) {
            // The picture can still be attached without its name.
        }
        const status = addRefById(id, name, width, height);
        if (status === 'full') return true;   // addRefById warned about the cap
        if (status === 'duplicate') {
            toast('该图片已在输入栏中');
            return true;
        }
        toast('已作为参考图填入输入栏');
        return true;
    }

    /* ── Textarea behaviour ──────────────────────────────────────────── */

    /*
     * OpenTu AIInputBar.tsx:770-862 (constants + resizeAIInputTextarea).
     * The composer has three sizes — collapsed, expanded and long-text — and
     * the textarea measures itself against the real line height so the box
     * grows with the content instead of relying on the `rows` attribute.
     */
    const AI_INPUT_COLLAPSED_ROWS = 1;
    const AI_INPUT_EXPANDED_ROWS = 4;
    const AI_INPUT_MAX_ROWS = 6;
    const AI_INPUT_PROMPT_EXPAND_TRIGGER_ROWS = 5;
    const AI_INPUT_LONG_TEXT_ROWS = 8;
    const AI_INPUT_LONG_TEXT_MAX_VIEWPORT_RATIO = 0.65;
    const AI_INPUT_LONG_TEXT_MIN_MAX_HEIGHT = 320;
    const AI_INPUT_LONG_TEXT_MAX_HEIGHT = 680;
    const AI_INPUT_LINE_HEIGHT = 1.5;

    /** Line height, vertical padding and border of the live textarea. */
    function textareaMetrics(textarea) {
        const styles = window.getComputedStyle(textarea);
        const fontSize = parseFloat(styles.fontSize) || 15;
        const lineHeight = parseFloat(styles.lineHeight) || fontSize * AI_INPUT_LINE_HEIGHT;
        const verticalPadding = parseFloat(styles.paddingTop) + parseFloat(styles.paddingBottom);
        const verticalBorder = parseFloat(styles.borderTopWidth) + parseFloat(styles.borderBottomWidth);
        return { lineHeight, verticalPadding, verticalBorder };
    }

    function textareaHeightForRows(textarea, rows) {
        const m = textareaMetrics(textarea);
        return Math.ceil(m.lineHeight * rows + m.verticalPadding + m.verticalBorder);
    }

    /**
     * How many rows the content actually occupies — explicit newlines plus the
     * wrapped height, whichever is larger (AIInputBar.tsx:806-822).
     */
    function textareaContentRows(textarea) {
        const m = textareaMetrics(textarea);
        let explicitRows = 1;
        for (let i = 0; i < textarea.value.length; i += 1) {
            if (textarea.value.charCodeAt(i) === 10) explicitRows += 1;
        }
        const previousHeight = textarea.style.height;
        textarea.style.height = 'auto';
        const contentHeight = textarea.scrollHeight;
        textarea.style.height = previousHeight;
        const visualRows = Math.ceil(Math.max(0, contentHeight - m.verticalPadding) / m.lineHeight);
        return Math.max(explicitRows, visualRows);
    }

    function longTextMaxHeight() {
        return Math.min(
            Math.max(Math.floor(window.innerHeight * AI_INPUT_LONG_TEXT_MAX_VIEWPORT_RATIO),
                AI_INPUT_LONG_TEXT_MIN_MAX_HEIGHT),
            AI_INPUT_LONG_TEXT_MAX_HEIGHT
        );
    }

    function resizePromptTextarea(textarea, resizeMode, fromHeight) {
        if (!textarea) return;
        /* The box grows / shrinks with a short height animation instead of
           jumping. Only the height is animated: the width is what re-wraps
           the text, and the width never changes here — animating it (as
           `transition: all` used to) is what made the text shake.

           ``fromHeight`` is the height the box had *before* the caller
           changed the state (a re-render has already applied the expanded
           class by the time we get here), so the animation starts from the
           size the user actually saw. */
        const before = fromHeight > 0 ? fromHeight : textarea.getBoundingClientRect().height;
        if (resizeMode === 'collapsed') {
            textarea.style.height = '';
            textarea.style.overflowY = '';
            animateTextareaHeight(textarea, before);
            return;
        }
        // The measurement is taken with the height released, so the content
        // height is the real one and not the height the box is currently
        // clipped to.
        textarea.style.height = 'auto';
        const contentHeight = textarea.scrollHeight;
        if (resizeMode === 'long-text') {
            textarea.style.height = longTextMaxHeight() + 'px';
            textarea.style.overflowY = 'auto';
            animateTextareaHeight(textarea, before);
            return;
        }
        const minHeight = textareaHeightForRows(textarea, AI_INPUT_EXPANDED_ROWS);
        const maxHeight = textareaHeightForRows(textarea, AI_INPUT_MAX_ROWS);
        textarea.style.height = Math.min(Math.max(contentHeight, minHeight), maxHeight) + 'px';
        textarea.style.overflowY = 'auto';
        animateTextareaHeight(textarea, before);
    }

    /**
     * 把输入框从刚才的高度平滑地过渡到新高度。
     *
     * 只在高度确实变了的时候动 —— 每次按键都会走 resize，而大多数按键
     * 并不改变行数，那些情况不该有任何动画。``before`` 是改动之前量到的
     * 高度，改动已经写进 ``style.height`` 了，这里只负责补上中间帧。
     */
    function animateTextareaHeight(textarea, before) {
        if (!before || typeof textarea.animate !== 'function') return;
        const after = textarea.getBoundingClientRect().height;
        if (!after || Math.abs(after - before) < 2) return;
        /* ``min-height`` 由展开 / 长文本的 class 设定，它会压住动画中的
           height —— 不一起动的话，展开那一帧已经跳到最终高度了。 */
        const minAfter = parseFloat(window.getComputedStyle(textarea).minHeight) || 0;
        const animation = textarea.animate(
            [
                { height: before + 'px', minHeight: before + 'px' },
                { height: after + 'px', minHeight: Math.min(minAfter, after) + 'px' },
            ],
            { duration: 200, easing: 'cubic-bezier(.22,.9,.26,1)' }
        );
        animation.onfinish = () => animation.cancel();
    }

    /**
     * OpenTu's `shouldKeepExpanded` (AIInputBar.tsx:7819-7828): the composer
     * stays tall while the user is typing, has unsubmitted content, or has
     * manually expanded it.
     */
    function shouldKeepExpanded() {
        /* 刚点过「清空」：输入框已经空了，用户要的是最初那个单行输入栏。
           光标通常还留在框里（``focused`` 为真），那一条不能把它重新撑开；
           下一次输入（或真正失去焦点后再点回来）就恢复正常。 */
        if (STATE.justCleared && !(STATE.prompt || '').trim() && !refCount()) return false;
        return STATE.longText
            || STATE.expanded
            || STATE.focused
            || hasUnsubmittedContent();
    }

    function hasUnsubmittedContent() {
        return !!(
            (STATE.prompt && STATE.prompt.length) ||
            refCount() ||
            STATE.suggestionVisible
        );
    }

    function inputResizeMode() {
        if (STATE.longText) return 'long-text';
        return shouldKeepExpanded() ? 'expanded' : 'collapsed';
    }

    function autoGrow(fromHeight) {
        const prompt = el('aibPrompt');
        if (!prompt) return;
        /* ``fromHeight`` is only passed by `render()`: the re-render has
           already flipped the composer between collapsed / expanded, so the
           size the user saw before it has to come from the caller. While
           typing, the box is measured right here. */
        const before = fromHeight > 0 ? fromHeight : prompt.getBoundingClientRect().height;
        resizePromptTextarea(prompt, inputResizeMode(), before);
        // The highlight layer has to follow the textarea's new box.
        syncRefHighlight();
        // OpenTu only offers the expand toggle once the content is taller than
        // 5 rows (AIInputBar.tsx:7841-7851).
        const canExpand = textareaContentRows(prompt) > AI_INPUT_PROMPT_EXPAND_TRIGGER_ROWS;
        if (canExpand !== STATE.canExpand) {
            STATE.canExpand = canExpand;
            if (!canExpand && STATE.longText) {
                STATE.longText = false;
                resizePromptTextarea(prompt, inputResizeMode());
            }
            render();
        }
    }

    function renderSendState() {
        const btn = el('aibSendBtn');
        if (!btn) return;
        const active = canSend();
        btn.classList.toggle('active', active);
        btn.disabled = !active;
    }

    function onPromptKeyDown(event) {
        // An IME composition is in flight. The flag lets the `input`
        // handler know that the text is still being assembled — the
        // `input` event itself does not carry `isComposing`.
        //
        // The flag is *not* cleared here when a composition starts: the
        // composition ends with a `compositionend` event, and the keydown
        // that follows it is not guaranteed to arrive (the IME may commit
        // the text without a key event at all). Clearing the flag here
        // would leave it stuck at `true` for the rest of the session, and
        // every later rewrite of the prompt would be skipped.
        if (event.isComposing || event.keyCode === 229) {
            STATE.composing = true;
            return;
        }
        STATE.composing = false;
        if (dd.open) return;

        // The ghost completion owns the space bar while it is on screen.
        //
        // Pressing space accepts the faint remainder of the favorite
        // prompt — the caret lands at the end of it, so the user can keep
        // typing. Without a ghost on screen the space is just a space.
        if (event.key === ' ') {
            const match = ghostMatch();
            if (match) {
                event.preventDefault();
                acceptGhost(match);
                return;
            }
        }

        // The reference menu owns the arrow keys while it is visible.
        if (STATE.refMenu.open) {
            const items = refMenuItems(STATE.refMenu.query);
            const styleItems = styleMenuItems(STATE.refMenu.query);
            if (STATE.styleMenu.index >= 0 && styleItems[STATE.styleMenu.index]) {
                if (event.key === 'ArrowDown') { event.preventDefault(); moveRefMenuHighlight(1); return; }
                if (event.key === 'ArrowUp') { event.preventDefault(); moveRefMenuHighlight(-1); return; }
                if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); insertStyleMention(styleItems[STATE.styleMenu.index].name); return; }
            }
            if (items.length || styleItems.length) {
                if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    moveRefMenuHighlight(1);
                    return;
                }
                if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    moveRefMenuHighlight(-1);
                    return;
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                    event.preventDefault();
                    if (!items.length && styleItems.length) { insertStyleMention(styleItems[0].name); return; }
                    const current = items.find((item) => item.index === STATE.refMenu.index);
                    insertRefMarker(current ? current.index : items[0].index);
                    return;
                }
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                closeRefMenu();
                return;
            }
        }

        // The suggestion panel owns the arrow keys while it is visible.
        if (STATE.suggestionVisible) {
            const groups = suggestionGroups();
            if (groups.all.length) {
                if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    STATE.suggestionIndex = (STATE.suggestionIndex + 1) % groups.all.length;
                    refreshSuggestions();
                    return;
                }
                if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    STATE.suggestionIndex =
                        (STATE.suggestionIndex - 1 + groups.all.length) % groups.all.length;
                    refreshSuggestions();
                    return;
                }
                if (event.key === 'Tab') {
                    event.preventDefault();
                    applySuggestion(groups.all[STATE.suggestionIndex]);
                    return;
                }
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                STATE.suggestionVisible = false;
                STATE.suggestionIndex = -1;
                render();
                return;
            }
        }

        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            submit();
            return;
        }
        if (event.key === '/') {
            event.preventDefault();
            STATE.suggestionVisible = true;
            STATE.suggestionIndex = -1;
            render();
            const next = el('aibPrompt');
            if (next) next.focus();
        }
    }

    function applySuggestion(text) {
        if (!text) return;
        STATE.prompt = text;
        STATE.suggestionVisible = false;
        STATE.suggestionIndex = -1;
        render();
        const next = el('aibPrompt');
        if (next) next.focus();
    }

    /**
     * Replace the whole prompt with the given text.
     *
     * The workspace's 「提示词」 panel uses it: clicking a saved scheme
     * drops its wording into the composer — the same thing clicking a
     * row of the 「我的提示词」 popover does.
     */
    function setPrompt(text) {
        const value = String(text == null ? '' : text);
        if (!value) return;
        STATE.prompt = value;
        syncAttachedStylesFromPrompt(value);
        STATE.suggestionVisible = false;
        STATE.suggestionIndex = -1;
        render();
        const next = el('aibPrompt');
        if (next) {
            next.focus();
            try { next.setSelectionRange(value.length, value.length); } catch (_e) { /* noop */ }
        }
    }

    function refreshSuggestions() {
        const panel = el('aibSuggestionPanel');
        if (!panel) { render(); return; }
        const host = el('aibBar');
        const fresh = renderSuggestions();
        if (fresh) panel.outerHTML = fresh;
        else if (host) {
            // No matches left — drop the panel but keep typing uninterrupted.
            const row = host.querySelector('.ai-input-bar__prompt-row');
            if (row) row.insertAdjacentHTML('afterend', '');
            panel.remove();
        }
        const freshPanel = el('aibSuggestionPanel');
        if (freshPanel) {
            const highlighted = freshPanel.querySelector('.prompt-suggestion-panel__item--highlighted');
            if (highlighted && highlighted.scrollIntoView) {
                highlighted.scrollIntoView({ block: 'nearest' });
            }
        }
    }

    /* ── Dropdown menus ──────────────────────────────────────────────── */

    function buildTypeMenu(trigger) {
        const types = Object.keys(TYPE_LABELS).filter(hasType);
        if (!types.length) {
            dd.show(trigger, '<div class="aib-dd__empty">没有可用的生成类型</div>', []);
            return;
        }
        const options = types.map((type) => ({
            selected: STATE.type === type,
            onSelect: () => {
                if (STATE.type === type) return;
                STATE.type = type;
                // Remember the tab so a reload lands on the same one.
                persistGenerationType(type);
                // Each generation type keeps its own prompt list (OpenTu's
                // promptStorageService scopes the history by model type).
                loadHistory();
                loadPinned();
                // Load the parameters remembered for this type's model.
                restoreParams();
                render();
            },
        }));
        const html =
            '<div class="aib-dd__header">' + svg('sparkles', 14) + '<span>生成类型 (↑↓ Tab)</span></div>' +
            '<div class="aib-dd__list">' +
            types.map((type) =>
                '<div class="aib-dd__item' + (STATE.type === type ? ' aib-dd__item--selected' : '') + '">' +
                '<span class="aib-dd__item-icon">' + svg(TYPE_ICONS[type], 14) + '</span>' +
                '<span class="aib-dd__item-label">' + esc(TYPE_LABELS[type]) + '</span>' +
                (STATE.type === type ? '<span class="aib-dd__item-check">' + svg('check', 14) + '</span>' : '') +
                '</div>'
            ).join('') +
            '</div>';
        dd.show(trigger, html, options);
    }

    /**
     * OpenTu ModelDropdown renders a search toolbar above a three-column
     * `VendorTabPanel` — provider | vendor category | model — plus a dashed
     * "add provider" action pinned to the bottom of the first column
     * (ModelDropdown.tsx:1319-1341). Rebuilding the same board here keeps model
     * browsing identical; the flat capability list it replaces only had one
     * dimension, so two providers were indistinguishable.
     */
    function buildModelMenu(trigger) {
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;
        picker.openModelMenu(trigger, pickerCtx());
    }

    function selectModel(value) {
        const config = apiConfig();
        if (!config) return;
        if (!config.isModelReady(value)) {
            toast('该供应商尚未配置 API Key', 'warn');
            const provider = config.providerForModel(value);
            openConfig(provider && provider.id);
            return;
        }
        STATE.model = value;
        // OpenTu `resolveGenerationTypeForModelSelection` (AIInputBar.tsx:864):
        // picking a model switches the generation type to match. A text model
        // belongs to the Agent tab, which is already the type it maps to, so
        // the Agent mode keeps its own type.
        const modelType = modelTypeFor(value);
        if (modelType && STATE.type !== modelType) {
            STATE.type = modelType;
            loadHistory();
            loadPinned();
        }
        // Remember the tab and the pick per generation type, so a reload
        // restores them instead of falling back to the default model
        // (OpenTu ai-model-selection-storage.ts:117-141).
        persistGenerationType(STATE.type);
        persistModelSelection(STATE.type, value);
        // Parameters are model-specific, so a model switch loads that model's
        // own remembered values (OpenTu `loadScopedAIInputModelParams`).
        restoreParams();
        STATE.advancedOpen = false;
        syncLegacyParamFields();
        if (config.setActiveModel) config.setActiveModel(value);
        render();
    }

    /** Persist the model pick for a generation type (OpenTu's storage). */
    function persistModelSelection(type, modelId) {
        const store = modelSelectionStore();
        if (!store) return;
        try {
            store.set(type, modelId);
        } catch (_err) { /* storage unavailable — best effort */ }
    }

    function modelSelectionStore() {
        return window.MagpieModelSelection || null;
    }

    /** Remember the generation type so a reload lands on the same tab. */
    function persistGenerationType(type) {
        const store = modelSelectionStore();
        if (!store || !store.preferences) return;
        try {
            store.preferences.setType(type);
        } catch (_err) { /* best effort */ }
    }

    /**
     * Restore the remembered generation type.
     *
     * The catalogue is not loaded yet on boot, so `hasType()` cannot be
     * trusted here — the check runs again once the providers arrive.
     *
     * A remembered type that no longer exists (video / audio / text) is
     * ignored — the composer falls back to 图片.
     */
    function restoreGenerationType() {
        const store = modelSelectionStore();
        if (!store || !store.preferences) return;
        let remembered = '';
        try {
            remembered = store.preferences.getType();
        } catch (_err) {
            remembered = '';
        }
        if (!remembered) return;
        if (!TYPE_LABELS[remembered]) return;
        if (STATE.type === remembered) return;
        STATE.type = remembered;
        STATE.paramsModel = '';
    }

    /** The generation type a model belongs to, or null when unknown. */
    function modelTypeFor(modelId) {
        const config = apiConfig();
        const all = (config && config.getModelOptions && config.getModelOptions()) || [];
        const hit = all.find((opt) => opt.value === modelId);
        if (!hit || !hit.capability) return null;
        // The Agent mode drives a text model; 图片 maps 1:1. The plain
        // "text" type is gone, so a text model lands on the Agent tab.
        const capability = hit.capability;
        if (capability === 'image') return 'image';
        if (capability === 'text') return 'agent';
        return null;
    }

    /* ── Parameters menu (OpenTu ParametersDropdown.tsx) ─────────────────── */

    // The whole menu — the panel, the 高级功能 toggle, the seed dice, the
    // keyboard map — lives in ``generation-picker.js``. The composer and the
    // batch canvas share it, so the parameter sets of the two screens are
    // guaranteed to be the same for the same model.
    function buildParamMenu(trigger) {
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;
        picker.openParamMenu(trigger, pickerCtx());
    }

    function buildCountMenu(trigger) {
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;
        picker.openCountMenu(trigger, pickerCtx());
    }

    /* ── Reference images ────────────────────────────────────────────── */

    // OpenTu reference-image limits (AIInputBar.tsx:4064, ReferenceImageUpload.tsx:36-37).
    //
    // 25MB is the hard ceiling — a bigger file is rejected outright. Above
    // 10MB the file is compressed before it becomes a data URL, because the
    // base64 payload travels inside the task row.
    const REF_MAX_IMAGE_BYTES = 25 * 1024 * 1024;
    const REF_COMPRESSION_THRESHOLD_BYTES = 10 * 1024 * 1024;

    // OpenTu's fallback ceiling when the binding declares no limit
    // (text-binding-capabilities.ts:22-30).
    const DEFAULT_REF_IMAGE_LIMIT = 6;

    // OpenTu's "保留原图" switch (reference-image-settings.ts) skips the
    // lossy compression. Magpie has no settings panel for it yet, so the
    // flag is read from localStorage and defaults to off.
    const REF_KEEP_ORIGINAL_KEY = 'magpie.aib.keep_original_image';

    function keepOriginalEnabled() {
        try {
            return window.localStorage.getItem(REF_KEEP_ORIGINAL_KEY) === 'true';
        } catch (_err) {
            return false;
        }
    }

    /**
     * OpenTu's per-model reference-image ceiling.
     *
     * OpenTu does NOT let the user set this: the ceiling lives on the
     * interface binding, which is inferred from the provider type and the
     * model id (``provider-routing/binding-inference.ts``); the limit is then
     * read off the binding metadata (``text-binding-capabilities.ts:22-30``),
     * falling back to 6 when the binding does not declare one.
     *
     * ``MagpieApiConfig.getModelMaxImageCount`` mirrors that inference, so the
     * composer and the executor (``task_queue.py``) agree on the ceiling.
     */
    function maxRefImages() {
        const provider = currentProvider();
        if (!provider) return DEFAULT_REF_IMAGE_LIMIT;
        const config = apiConfig();
        if (!config || typeof config.getModelMaxImageCount !== 'function') {
            return DEFAULT_REF_IMAGE_LIMIT;
        }
        const modelId = currentModelId();
        if (!modelId) return DEFAULT_REF_IMAGE_LIMIT;
        const option = selectedOption();
        const count = Number(config.getModelMaxImageCount(
            provider, modelId, option ? option.capability : null));
        if (Number.isFinite(count) && count > 0) return Math.floor(count);
        return DEFAULT_REF_IMAGE_LIMIT;
    }

    /**
     * Compress an image blob down to the target size, mirroring OpenTu's
     * `compressImageBlob` (packages/utils/src/media/image.ts:474-523).
     *
     * OpenTu binary-searches the JPEG quality between the strategy's bounds
     * (8 iterations) and keeps the best result that fits. The same search is
     * reproduced here so the bytes the provider receives match.
     */
    function compressImageBlob(blob, targetSizeMB) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = () => {
                URL.revokeObjectURL(url);
                const canvas = document.createElement('canvas');
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
                const ctx = canvas.getContext('2d');
                if (!ctx) { reject(new Error('无法创建画布上下文')); return; }
                ctx.drawImage(img, 0, 0);

                const targetBytes = targetSizeMB * 1024 * 1024;
                let minQuality = 0.5;
                let maxQuality = 0.9;
                let best = blob;
                let bestQuality = 0.8;

                const encode = (quality) => new Promise((res) => {
                    canvas.toBlob((out) => res(out), 'image/jpeg', quality);
                });

                (async () => {
                    for (let i = 0; i < 8; i += 1) {
                        const quality = (minQuality + maxQuality) / 2;
                        const out = await encode(quality);
                        if (out && out.size <= targetBytes) {
                            best = out;
                            bestQuality = quality;
                            maxQuality = quality;
                        } else {
                            minQuality = quality;
                        }
                        if (maxQuality - minQuality < 0.01) break;
                    }
                    if (best === blob) {
                        // Even the lowest quality did not fit; keep the smallest
                        // candidate we produced so the payload still shrinks.
                        const smallest = await encode(minQuality);
                        if (smallest && smallest.size < blob.size) best = smallest;
                    }
                    resolve({ blob: best, quality: bestQuality });
                })().catch(() => reject(new Error('图片压缩失败')));
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('图片读取失败'));
            };
            img.src = url;
        });
    }

    /**
     * Read a file into a data URL and measure it — OpenTu's
     * `fileToBase64WithDimensions` (AIInputBar.tsx:4011-4038).
     */
    function fileToBase64WithDimensions(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                const url = reader.result;
                const img = new Image();
                img.onload = () => resolve({
                    url: url,
                    width: img.naturalWidth || 0,
                    height: img.naturalHeight || 0,
                });
                // A file that is not a decodable image still yields a data URL:
                // the provider decides whether it can use it.
                img.onerror = () => resolve({ url: url, width: 0, height: 0 });
                img.src = url;
            };
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    }

    /**
     * Pull image files out of a clipboard payload.
     *
     * Mirrors gallery.js ``clipboardImageFiles`` but is self-contained: the
     * global handler refuses to run inside a textarea, so the composer cannot
     * borrow it. Also unpacks the ``text/html`` variant, which is how some
     * browsers expose a copied image instead of a file item.
     */
    function pastedImageFiles(clipboardData) {
        if (!clipboardData) return [];
        const items = Array.prototype.slice.call(clipboardData.items || []);
        const files = items
            .filter((item) => item.kind === 'file' && item.type &&
                item.type.toLowerCase().indexOf('image/') === 0)
            .map((item) => item.getAsFile())
            .filter(Boolean);

        if (files.length) return files;

        const html = clipboardData.getData
            ? (clipboardData.getData('text/html') || '')
            : '';
        if (!html) return [];
        const matches = html.match(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi);
        if (!matches) return [];
        return matches.slice(0, 6).map((dataUrl, index) => {
            const mime = dataUrl.slice(5, dataUrl.indexOf(';'));
            const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
            let binary = '';
            try {
                binary = window.atob(base64);
            } catch (_err) {
                binary = '';
            }
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
            return new File([bytes], 'pasted-' + (index + 1) + '.png', { type: mime });
        });
    }

    /**
     * Attach a reference image. Returns 'ok' | 'duplicate' | 'full' so
     * callers outside the composer (the gallery's "填入输入栏" button) can
     * report the outcome instead of guessing.
     *
     * The ceiling comes from the model (OpenTu
     * `getTextBindingMaxImageCount`), not from a hard-coded number.
     */
    function addRef(ref) {
        const limit = maxRefImages();
        // The limit counts the pictures that are attached, not the slots:
        // an empty slot costs nothing.
        if (refCount() >= limit) {
            toast('当前模型最多附加 ' + limit + ' 张参考图', 'warn');
            return 'full';
        }
        const duplicate = STATE.refs.some((item) => item && item.value === ref.value && item.kind === ref.kind);
        if (duplicate) return 'duplicate';
        // A free slot is filled before a new one is opened, so a picture
        // that was removed and added again goes back to the number it had
        // before — the "图一" in the prompt becomes a thumbnail again.
        const slot = nextSlot();
        STATE.refs[slot] = ref;
        // The prompt may have been written *before* the picture was
        // attached — "把图一和图二拼在一起". Now that the picture is there,
        // those references have to become real markers, so the prompt is
        // scanned again.
        syncRefMarkers();
        return 'ok';
    }

    /**
     * Attach a gallery image as a reference image, by library id.
     *
     * The gallery grid calls this when the user picks "填入输入栏" on a card.
     * The id is what the task queue resolves back to a file on disk
     * (task_queue._normalize_reference_images), so the reference survives the
     * round-trip to the provider.
     *
     * The file name is only used as the chip's tooltip — it is never written
     * into the prompt, so the model does not see a `[#id] filename` marker.
     */
    function addRefById(id, name, width, height) {
        const value = String(id);
        const status = addRef({
            type: 'image',
            kind: 'id',
            value: value,
            // The preview is a 36px chip, so the cached webp thumbnail is
            // enough — the provider still receives the original file, which
            // the task queue resolves from the library id.
            url: '/api/thumb/' + encodeURIComponent(value) + '?w=160',
            name: name || '',
            width: Number(width) || 0,
            height: Number(height) || 0,
        });
        if (status === 'ok') render();
        return status;
    }

    /**
     * Attach several gallery images as reference images, in order.
     *
     * The workspace's 「提示词」 panel uses it: clicking a saved card
     * drops its wording **and** its reference pictures into the composer.
     * A card is a prompt *plus* the pictures it was written for — filling
     * in only the words would leave the user with a prompt that talks
     * about 「图一」 and 「图二」 while the composer has no pictures at all.
     *
     * The ids come in the order the pictures should sit in the strip:
     * 参考图1 first, 参考图2 second.
     *
     * @param {Array<number>} ids the library image ids, in order
     * @returns {{added: number, skipped: number, full: boolean}}
     */
    function addRefsByIds(ids) {
        const list = (ids || []).filter((id) => id != null && id !== '');
        if (!list.length) return { added: 0, skipped: 0, full: false };
        /* 提示词预设里的参考图来自图库面板：这是显式图库操作，不能继承
           之前可能残留的预览编辑会话。 */
        if (typeof clearPreviewEditSource === 'function') clearPreviewEditSource();
        let added = 0;
        let skipped = 0;
        let full = false;
        // ``addRef`` 会在最后重画整个输入栏 —— 而重画会把 textarea
        // 这个节点换掉，光标就没了。所以先记下光标在哪，画完再放回去。
        const wasFocused = document.activeElement === el('aibPrompt');
        list.forEach((id) => {
            const status = addRefById(id, '', 0, 0);
            if (status === 'ok') {
                added += 1;
            } else if (status === 'full') {
                full = true;
            } else {
                // 重复 —— 图已经在输入栏里了。
                skipped += 1;
            }
        });
        if (added) render();
        if (wasFocused) {
            const next = el('aibPrompt');
            if (next) {
                next.focus();
                const caret = next.value.length;
                try { next.setSelectionRange(caret, caret); } catch (_e) { /* noop */ }
            }
        }
        return { added: added, skipped: skipped, full: full };
    }

    /* ── Prefill (OpenTu requestAIInputPrefill) ────────────────────── */

    /**
     * Fill the composer with a payload produced elsewhere.
     *
     * Ported from OpenTu's ``AI_INPUT_PREFILL_EVENT`` handler
     * (``components/ai-input-bar/AIInputBar.tsx``): the generation type is
     * switched, the model is selected, the prompt / reference images /
     * parameters / count are restored, and the input is focused — the user
     * still has to press send.
     *
     * ``payload`` is the same shape the server's ``/api/tasks/{id}/prefill``
     * returns: ``{generationType, prompt, images, model, params, count}``.
     */
    function prefill(payload) {
        if (!payload || typeof payload !== 'object') return false;

        // The generation type is only switched when the payload actually
        // names one. The task queue always names it (a finished task knows
        // what it was), but the chat assistant may leave it out -- and
        // silently flipping the user from 「Agent」 to 「图片」 just because
        // they took a suggestion would be rude.
        const generationType = payload.generationType;
        // The video / audio / text types are gone from the menu — a text
        // task lands on the Agent tab, the rest fall back to 图片.
        const type = (generationType === 'agent' || generationType === 'text')
            ? 'agent'
            : 'image';
        if (generationType && TYPE_LABELS[type]) {
            STATE.type = type;
            persistGenerationType(STATE.type);
            loadHistory();
            loadPinned();
        }

        // The model travels in the composer's own `providerId::model` form,
        // so it can be matched against the selectable models directly.
        const model = payload.model || '';
        if (model) {
            const options = (apiConfig() && apiConfig().getModelOptions && apiConfig().getModelOptions()) || [];
            const match = options.find((opt) => opt.value === model);
            if (match) {
                STATE.model = match.value;
                persistModelSelection(STATE.type, match.value);
            } else {
                // The provider or the model is gone — keep the current pick
                // rather than leaving the composer without a model.
                const decoded = (apiConfig() && apiConfig().decodeChannelModel)
                    ? apiConfig().decodeChannelModel(model) : null;
                if (decoded && decoded.model) {
                    STATE.model = model;
                    persistModelSelection(STATE.type, model);
                }
            }
        }

        // Parameters are model-scoped: start from the remembered values of
        // the selected model and let the payload override them.
        restoreParams();
        const params = payload.params || {};
        Object.keys(params).forEach((key) => {
            const value = params[key];
            if (value === null || value === undefined || value === '') return;
            // A nested structure is never a generation parameter — it is a
            // snapshot. Letting it in is what made "恢复编辑 → 再次生成"
            // fold the previous snapshot into the next one, one level per
            // round, until the depth blew the stack.
            if (value !== null && typeof value === 'object') return;
            // The source metadata describes where the *old* task came
            // from. A new snapshot must not carry it (OpenTu drops
            // ``generationOrigin`` the same way).
            if (key === 'params' || key === 'sourceTaskId' || isRouteMetadataKey(key)) return;
            // Numbers and booleans are stored as strings — that is how
            // the scoped preferences store them (model-selection.js).
            STATE.params[key] = (typeof value === 'number' || typeof value === 'boolean')
                ? String(value)
                : value;
        });
        STATE.paramsModel = STATE.model;
        syncLegacyParamFields();

        if (payload.count && Number(payload.count) > 0) {
            STATE.count = Number(payload.count);
        }

        // The reference images replace whatever was attached before — the
        // same behaviour as OpenTu's ``setUploadedContent(nextUploadedContent)``.
        //
        // Except in ``append`` mode: there the user already has references
        // of their own, and dropping them would take away pictures they
        // deliberately picked. The new ones are added next to them
        // (``addRef`` skips the duplicates).
        if (!payload.append) {
            STATE.refs = [];
        }
        (payload.images || []).forEach((image) => {
            if (!image || !image.kind || !image.value) return;
            addRef({
                type: 'image',
                kind: image.kind,
                value: String(image.value),
                url: image.url || (image.kind === 'id'
                    ? '/api/thumb/' + encodeURIComponent(image.value) + '?w=160'
                    : String(image.value)),
                name: image.name || '',
                width: Number(image.width) || 0,
                height: Number(image.height) || 0,
            });
        });

        // The prompt either replaces what was there, or is appended to it.
        //
        // Replacing is the default (``prefill`` from the task queue does
        // that). The chat assistant sets ``append`` when the user already
        // has something in the composer — clobbering their words would be
        // rude, and the assistant cannot see the current text to merge it.
        if (payload.append) {
            const existing = (STATE.prompt || '').trim();
            STATE.prompt = existing
                ? existing + '\n' + (payload.prompt || '')
                : (payload.prompt || '');
        } else {
            STATE.prompt = payload.prompt || '';
        }

        // The prompt may name the pictures in the loose way ("图一",
        // "图二"), and it may have been written before the pictures were
        // attached at all. Now that the pictures are here, those
        // references have to become real markers.
        //
        // The scan runs on the state's own text: the textarea on screen
        // still holds the *old* prompt at this point, and `render()` puts
        // the rewritten text into it afterwards.
        const normalized = normalizeRefMarkersInText(
            STATE.prompt, STATE.prompt.length, STATE.refs, true);
        if (normalized) STATE.prompt = normalized.text;

        STATE.suggestionVisible = false;
        STATE.suggestionIndex = -1;
        render();
        focusInput();
        return true;
    }

    /**
     * Insert text into the prompt at the caret, keeping the caret after the
     * inserted text.
     *
     * Used by the queue to drop a finished text result back into the
     * composer without clobbering what the user already typed. The gallery
     * deliberately does *not* use it — a picture attached as a reference
     * image must not put its `[#id] filename` marker into the prompt.
     */
    function insertText(text) {
        if (!text) return;
        const prompt = el('aibPrompt');
        if (!prompt) {
            STATE.prompt = STATE.prompt ? STATE.prompt + text : text;
            render();
            return;
        }
        const start = prompt.selectionStart == null ? prompt.value.length : prompt.selectionStart;
        const end = prompt.selectionEnd == null ? prompt.value.length : prompt.selectionEnd;
        const before = prompt.value.slice(0, start);
        const after = prompt.value.slice(end);
        // Keep the inserted text on its own when it follows other content.
        const needsSpace = before && !/\s$/.test(before);
        const chunk = (needsSpace ? ' ' : '') + text;
        prompt.value = before + chunk + after;
        STATE.prompt = prompt.value;
        render();
        const next = el('aibPrompt');
        if (next) {
            const caret = start + chunk.length;
            next.focus();
            try { next.setSelectionRange(caret, caret); } catch (_e) { /* noop */ }
        }
    }

    /**
     * The project the gallery is currently showing.
     *
     * The gallery publishes it (``gallery-context.js``) whenever the user
     * opens a project. The reference images uploaded here and the pictures
     * the composer generates both land in it.
     */
    function currentGalleryFolderId() {
        const context = window.MagpieGalleryContext;
        if (!context || typeof context.getFolderId !== 'function') return null;
        const id = context.getFolderId();
        return (id === null || id === undefined || !Number.isFinite(Number(id)))
            ? null
            : Number(id);
    }

    /**
     * Upload a picture into the gallery and return its library id.
     *
     * The picture lands in the project the user is looking at — the same
     * project the pictures generated from it end up in.
     *
     * Returns ``null`` when the upload failed; the caller then falls back
     * to attaching the raw file, so a failing gallery must never stop the
     * user from working.
     */
    function uploadReferenceToLibrary(blob, name) {
        return new Promise((resolve) => {
            const folderId = currentGalleryFolderId();
            const form = new FormData();
            // The compressed blob is a JPEG, so the name has to say so too —
            // a PNG name on JPEG bytes would give the picture the wrong
            // extension in the gallery.
            const fileName = nameForBlob(blob, name);
            form.append('files', blob, fileName);
            const url = folderId === null
                ? '/api/upload-references'
                : '/api/upload-references?folder_id=' + encodeURIComponent(folderId);
            fetch(url, { method: 'POST', body: form })
                .then((res) => res.json().catch(() => null))
                .then((data) => {
                    const image = data && Array.isArray(data.images) && data.images[0];
                    if (!image || !image.id) { resolve(null); return; }
                    // The picture is now part of the gallery — the grid has to
                    // show it without waiting for the next poll.
                    refreshGallery();
                    resolve({
                        id: image.id,
                        name: image.filename || fileName,
                        width: Number(image.width) || 0,
                        height: Number(image.height) || 0,
                    });
                })
                .catch(() => resolve(null));
        });
    }

    /**
     * The name a blob is stored under.
     *
     * The extension follows the bytes: a compressed blob is a JPEG, so a
     * name that still said ``.png`` would give the picture in the gallery
     * the wrong extension.
     */
    function nameForBlob(blob, name) {
        const original = name || blob.name || 'reference.png';
        const type = blob.type || '';
        if (!type) return original;
        const extension = type === 'image/jpeg' ? '.jpg'
            : type === 'image/png' ? '.png'
            : type === 'image/webp' ? '.webp'
            : type === 'image/gif' ? '.gif'
            : null;
        if (!extension) return original;
        const base = original.replace(/\.[^./\\]+$/, '') || 'reference';
        return base + extension;
    }

    /**
     * Refresh the gallery after the composer put a picture into it.
     *
     * The picture belongs to the project the user has open, so it must show
     * up there right away — the user just uploaded it. It also becomes the
     * cover of the master library and of its project, so the workspace
     * sidebar has to be refetched too — ``gallery.js`` owns
     * ``refreshGallery()`` for exactly that reason.
     */
    function refreshGallery() {
        try {
            if (typeof window.refreshGallery === 'function') {
                window.refreshGallery();
                return;
            }
            // Fallback for an older gallery.js.
            if (typeof window.loadImages === 'function') window.loadImages();
            if (typeof window.loadStats === 'function') window.loadStats();
        } catch (_err) {
            // A gallery that cannot refresh must not break the upload.
        }
    }

    /**
     * Attach a picture that could not be imported into the gallery.
     *
     * The bytes travel inside the task row as a data URL — the composer
     * still works, the picture is simply not in the gallery.
     */
    function attachReferenceAsDataUrl(blob, name) {
        return fileToBase64WithDimensions(blob).then((info) => ({
            type: 'image',
            kind: 'url',
            value: info.url,
            url: info.url,
            name: name || '参考图',
            width: info.width || 0,
            height: info.height || 0,
        }));
    }

    /**
     * Import local image files as reference images.
     *
     * Mirrors OpenTu's `importLocalImages` (AIInputBar.tsx:4040-4193): each
     * file is validated, compressed when it is large, and appended to the
     * reference list.
     *
     * The file is also imported into the gallery — into the project the
     * user is looking at — and the reference then points at that library
     * id. The provider receives the original file (resolved from the
     * library) instead of a base64 blob that would have to travel inside
     * the task row, and the picture stays reachable from the gallery.
     */
    function importLocalImages(files) {
        const list = Array.prototype.slice.call(files || []);
        if (!list.length) return;
        const keepOriginal = keepOriginalEnabled();
        const limit = maxRefImages();
        let added = 0;

        list.forEach((file) => {
            if (!file.type || file.type.indexOf('image/') !== 0) {
                toast('仅支持图片参考图', 'warn');
                return;
            }
            if (file.size > REF_MAX_IMAGE_BYTES) {
                toast('图片不能超过 25MB', 'warn');
                return;
            }
            if (refCount() + added >= limit) {
                toast('当前模型最多附加 ' + limit + ' 张参考图', 'warn');
                return;
            }

            // The picture is compressed before it is uploaded, so the gallery
            // keeps the same bytes the provider will receive.
            const prepare = !keepOriginal && file.size > REF_COMPRESSION_THRESHOLD_BYTES
                // OpenTu compresses above 10MB, targeting 5MB (its "medium"
                // strategy for 10-15MB files).
                ? compressImageBlob(file, 5).then((result) => result.blob)
                : Promise.resolve(file);

            prepare.then((blob) => {
                // The picture goes into the gallery first, so the reference
                // can point at the library id — the same shape a picture
                // picked from the gallery has.
                uploadReferenceToLibrary(blob, file.name).then((imported) => {
                    if (imported) {
                        const status = addRef({
                            type: 'image',
                            kind: 'id',
                            value: String(imported.id),
                            url: '/api/thumb/' + encodeURIComponent(imported.id) + '?w=160',
                            name: imported.name,
                            width: imported.width,
                            height: imported.height,
                        });
                        if (status === 'ok') {
                            added += 1;
                            render();
                        }
                        return;
                    }
                    // The gallery is unreachable — attach the raw file so the
                    // reference is not lost.
                    attachReferenceAsDataUrl(blob, file.name).then((ref) => {
                        const status = addRef(ref);
                        if (status === 'ok') {
                            added += 1;
                            render();
                        }
                    }).catch(() => {
                        toast('参考图读取失败', 'error');
                    });
                });
            }).catch(() => {
                toast('参考图读取失败', 'error');
            });
        });
    }

    /** Back-compat alias — the old name is still referenced by the drag handler. */
    function handleFiles(files) {
        importLocalImages(files);
    }

    /**
     * Put the swap panel next to the chip it belongs to.
     *
     * The panel is fixed, so it is placed with the chip's viewport
     * rectangle. It flips above the chip when there is no room below, and
     * it stays inside the viewport on either side.
     *
     * @param {HTMLElement} panel the panel node
     * @param {number} target zero-based index of the chip being replaced
     */
    function positionRefSwapPanel(panel, target) {
        const chip = document.querySelector('.aib-ref-chip[data-aib-chip-index="' + target + '"]');
        if (!chip) return;
        const anchor = chip.getBoundingClientRect();
        const size = panel.getBoundingClientRect();
        const gap = 6;
        const margin = 8;

        let top = anchor.bottom + gap;
        if (top + size.height > window.innerHeight - margin) {
            top = anchor.top - gap - size.height;
        }
        if (top < margin) top = Math.max(margin, window.innerHeight - margin - size.height);

        let left = anchor.left;
        if (left + size.width > window.innerWidth - margin) {
            left = window.innerWidth - margin - size.width;
        }
        if (left < margin) left = margin;

        panel.style.position = 'fixed';
        panel.style.left = Math.round(left) + 'px';
        panel.style.top = Math.round(top) + 'px';
        panel.style.zIndex = '980';
    }

    /**
     * Replace the picture a reference chip points at.
     *
     * The chip stands for one *position* in the reference list, and the
     * marker in the prompt points at that position by number. Replacing the
     * picture therefore keeps the number — and with it every marker in the
     * prompt — valid. Only the picture behind the chip changes.
     *
     * The candidates are the pictures that are already attached to the
     * composer — the strip above the input — not the whole gallery. The
     * question the user is asking is "which one of *these* should take this
     * spot?", and the attached pictures are the ones they can see.
     *
     * @param {number} index zero-based index into `STATE.refs`
     */
    function replaceRef(index) {
        const target = Number(index);
        if (!Number.isFinite(target) || target < 0 || target >= STATE.refs.length) return;
        openRefSwapPanel(target);
    }

    /**
     * The "replace this picture" panel.
     *
     * It floats next to the chip and lists the attached pictures. Picking
     * one swaps it into the chip's slot.
     *
     * @param {number} target zero-based index of the chip being replaced
     */
    function openRefSwapPanel(target) {
        const existing = document.getElementById('aibRefSwapPanel');
        if (existing) existing.remove();

        // Only the *other* pictures are candidates: replacing a picture
        // with itself would be a no-op.
        const candidates = STATE.refs
            .map((ref, index) => ({ ref, index }))
            .filter((item) => Boolean(item.ref))
            .filter((item) => item.index !== target);
        if (!candidates.length) {
            toast('没有其他可替换的参考图', 'warn');
            return;
        }

        const panel = document.createElement('div');
        panel.className = 'aib-ref-swap';
        panel.id = 'aibRefSwapPanel';
        panel.innerHTML =
            '<div class="aib-ref-swap__head">替换为</div>' +
            '<div class="aib-ref-swap__grid">' +
            candidates.map((item) =>
                '<button class="aib-ref-swap__cell" type="button" ' +
                'data-aib-swap-from="' + item.index + '" ' +
                'title="' + esc(item.ref.name || ('图片 ' + (item.index + 1))) + '">' +
                '<img src="' + esc(item.ref.url) + '" alt="">' +
                '<span class="aib-ref-swap__num">' + (item.index + 1) + '</span>' +
                '</button>'
            ).join('') +
            '</div>';

        document.body.appendChild(panel);
        positionRefSwapPanel(panel, target);

        const close = () => {
            panel.remove();
            document.removeEventListener('mousedown', onOutside, true);
            document.removeEventListener('keydown', onKey, true);
            window.removeEventListener('resize', close);
            window.removeEventListener('scroll', close, true);
        };
        const onOutside = (event) => {
            if (panel.contains(event.target)) return;
            close();
        };
        const onKey = (event) => {
            if (event.key === 'Escape') { event.preventDefault(); close(); }
        };

        panel.querySelectorAll('[data-aib-swap-from]').forEach((cell) => {
            cell.addEventListener('click', () => {
                const from = Number(cell.dataset.aibSwapFrom);
                close();
                swapRef(target, from);
            });
        });

        document.addEventListener('mousedown', onOutside, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', close);
        window.addEventListener('scroll', close, true);
    }

    /**
     * Put the picture at `from` into the slot at `to`.
     *
     * The swap goes through the *positions*, so the marker that points at
     * the slot keeps its number and stays valid.
     *
     * @param {number} to zero-based index of the slot to replace
     * @param {number} from zero-based index of the picture to put there
     */
    function swapRef(to, from) {
        const target = Number(to);
        const source = Number(from);
        if (!Number.isFinite(target) || !Number.isFinite(source)) return;
        if (target < 0 || target >= slotCount()) return;
        if (source < 0 || source >= slotCount()) return;
        if (target === source) return;

        const previous = STATE.refs[target];
        const next = STATE.refs[source];
        if (previous && next && previous.kind === next.kind &&
            String(previous.value) === String(next.value)) {
            return; // the same picture — nothing to replace
        }
        STATE.refs[target] = next;
        // The picture that was in the target slot is now free; it takes the
        // source slot, so no picture is lost.
        STATE.refs[source] = previous;
        render();
    }

    /* ── Submit ──────────────────────────────────────────────────────── */

    function submit() {
        // A second submit while the first one is still in flight would
        // create two tasks for one prompt (and bill the provider twice).
        // The flag is set *before* any work is done, so a re-entrant call
        // — a double click, an Enter key while the button is disabled, a
        // queued event — is rejected right away.
        if (STATE.sending) return;
        const prompt = (STATE.prompt || '').trim();
        if (!prompt) {
            toast('请输入提示词', 'warn');
            return;
        }
        if (!isModelReady()) {
            toast('请先完成 API 配置并选择可用模型', 'warn');
            openConfig();
            return;
        }
        const queue = taskQueue();
        if (!queue) {
            toast('任务队列尚未就绪', 'error');
            return;
        }

        // From here on the submission is in flight — no second one may
        // start, even if something below throws.
        STATE.sending = true;

        // A late rejection/throw must be able to restore a preview session.
        // Declare these before the try block so both catch paths can see
        // them even when something throws while building the payload.
        let _inPreviewEdit = false;
        let _previewSourceId = 0;
        let _previewStageImageId = 0;
        let _previewSessionCommitted = false;

        try {
        // A marker can point at a picture that is not attached any more —
        // the picture was removed while the prompt was being written. Such
        // a marker would point at the wrong picture, so it is dropped.
        const validated = validateRefMarkers(prompt, STATE.refs);
        if (validated.removed) {
            STATE.prompt = validated.text;
            toast('有 ' + validated.removed + ' 个图片引用已失效，已移除', 'warn');
        }

        // The loose spellings ("图一", "图二") that never became markers are
        // normalised here as well. They are real references — the pictures
        // are attached and the numbers point at them — and the model reads
        // the canonical marker, not the prose.
        const normalized = normalizeRefMarkersInText(
            validated.text, validated.text.length, STATE.refs, true);
        if (normalized) STATE.prompt = normalized.text;

        // The prompt that goes upstream carries an extra block that spells
        // out what `[图N]的X` means. The block travels *beside* the prompt
        // rather than inside it: the task row keeps the user's own words,
        // so the "以当前提示词再次生成" button fills the composer back in
        // with the prompt the person actually wrote.
        const provider = currentProvider();

        // Only the pictures that are attached go to the provider, and the
        // provider numbers them by the order it received them. The
        // composer numbers them by *slot*, and a slot can be empty — so
        // the prompt has to be renumbered on the way out, and a marker
        // that points at an empty slot is dropped (it has no picture).
        //
        // The order matters: the dangling markers are dropped *first*,
        // while the text still carries the slot numbering, and only the
        // markers that survive are renumbered into the provider's
        // numbering.
        //
        // The composer's own text keeps the slot numbering: the "图一"
        // the user wrote is still "图一" in the box, it is only the copy
        // that travels that is renumbered.
        const withoutDangling = dropEmptySlotMarkers(STATE.prompt, STATE.refs);
        const remapped = remapRefMarkersForSend(withoutDangling, STATE.refs);
        const outgoing = remapped.text;
        const hints = buildReferenceHints(
            outgoing, occupiedRefs(), rawVendorOf(STATE.model));

        render();

        // The parameters that go into the task row.
        //
        // ``STATE.params`` holds the composer's own flat map (the model
        // catalogue's parameter ids → their values). It must not carry a
        // nested structure: a snapshot inside the parameter map is what
        // made "恢复编辑 → 再次生成" fold the previous snapshot into the
        // next one, one level per round, until the depth blew the stack.
        //
        // The source metadata (``params`` / ``sourceTaskId``) is dropped
        // the same way — a new snapshot describes *this* generation, not
        // where the last one came from (OpenTu drops ``generationOrigin``
        // the same way, ``generation-node-lifecycle.ts:87``).
        const outgoingParams = {};
        Object.keys(STATE.params || {}).forEach((key) => {
            const value = STATE.params[key];
            if (value === null || value === undefined || value === '') return;
            if (typeof value === 'object') return;
            if (key === 'params' || key === 'sourceTaskId' || isRouteMetadataKey(key)) return;
            outgoingParams[key] = value;
        });

        // 预览里点「编辑」展开的输入栏：这次发送是挂在当前预览图下面的
        // 一次编辑 —— 进队列、结果不单独进图库，留在预览里看进度。
        // 只认显式会话 generationContext：加入参考图、拖拽、预设回填、
        // 残留的灯箱 class / _lbCurrentId 都不能把图库发送误标成预览编辑。
        const _generationContext = activeGenerationContext();
        _inPreviewEdit = _generationContext.surface === 'preview';
        _previewSourceId = _inPreviewEdit ? _generationContext.previewSourceImageId : 0;
        _previewStageImageId = _generationContext.previewStageImageId || _previewSourceId;
        /* 任务创建后发送路径会统一清会话；若创建失败，必须把预览会话
           留给用户重试，否则下一次图库发送会莫名其妙变成图库任务。 */

        queue.createTask({
        prompt: outgoing,
        model: STATE.model,
        providerId: provider ? provider.id : '',
        type: STATE.type === 'agent' ? 'text' : STATE.type,
        // 发送时的工作区决定进度卡归属：预览发起才写预览字段，
        // 图库发起（哪怕引用了预览封面）一律保持 gallery，绝不继承旧会话。
        surface: _generationContext.surface,
        generationContext: _generationContext,
        // The picture the task produces belongs to the project the user
        // is looking at — the queue imports it into that folder.
        folderId: currentGalleryFolderId(),
            // The composer's parameters come **first**, the fields the
            // composer owns **last** — so ``count`` / ``refs`` /
            // ``referenceBlock`` cannot be overwritten by a stale value
            // that happened to share their name.
            params: Object.assign({}, outgoingParams, {
                count: STATE.count,
                // OpenTu sends the references as a plain list of image URLs
                // (`referenceImages`, AIInputBar.tsx:5707). Magpie keeps the
                // gallery id so the file never has to be duplicated inside the
                // task row; the queue resolves the id back to the bytes.
                //
                // The empty slots are left out: the provider only ever sees
                // the pictures that are attached.
                refs: occupiedRefs().map((ref) => ({
                    kind: ref.kind,
                    value: ref.value,
                    name: ref.name || '',
                    width: ref.width || 0,
                    height: ref.height || 0,
                    // Flow 风格的局部编辑：选区蒙版挂在参考图上，执行器
                    // （``task_queue._resolve_mask_reference``）按
                    // 「id / URL / 本地路径」解析后作为 mask 一起发。
                    ...(ref.maskImage ? {maskImage: ref.maskImage} : {}),
                })),
                // The machine-written reference block. It is joined onto the
                // prompt by the executor, right before the upstream call.
                referenceBlock: hints,
                styleRefs: attachedStyleRefsPayload(),
                // 所有发送都带归属上下文；图库发起时 surface 固定为 gallery，
                // 即使参考图来自预览封面也不会被路由回那张图的预览。
                generationContext: _generationContext,
                ...(_inPreviewEdit ? {
                    previewEdit: true,
                    sourceImageId: _previewSourceId,
                    rootSourceImageId: _previewSourceId,
                    stageImageId: _generationContext.previewStageImageId || _previewSourceId,
                } : {}),
            }),
        }).then((result) => {
            // The history keeps the user's own wording — the machine
            // written reference block never enters it.
            saveHistory(validated.text);
            STATE.prompt = '';
            STATE.refs = [];
            STATE.attachedStyles = [];
            // The preview-edit session is consumed by a successful send.
            // Leaving it set would tag the NEXT send (typed back in the
            // gallery after closing the preview) as a preview edit too.
            _previewSessionCommitted = true;
            clearPreviewEditSource();
            STATE.sending = false;
            STATE.suggestionVisible = false;
            STATE.refMenu.open = false;
            STATE.refMenu.query = '';
            STATE.refMenu.index = -1;
            render();
            // OpenTu FR-002: the form resets immediately so the next request
            // can be typed while this one is still running. The toast tells
            // the user where the progress is.
            const count = result && result.count ? result.count : 1;
            toast(count > 1 ? ('已加入队列（' + count + ' 个任务）') : '已加入队列');
            if (_inPreviewEdit && window.MagpiePreviewEdits
                && typeof window.MagpiePreviewEdits.register === 'function') {
                // 留在预览里：右侧追加生成信息、左侧大图显示进度图，
                // 不切到队列页签。
                window.MagpiePreviewEdits.register(result, _previewSourceId);
            } else if (typeof window.switchWorkspaceTab === 'function') {
                // Jump to the queue so the user watches the request they just
                // sent — this is the "发送即见进度" link.
                window.switchWorkspaceTab('queue');
            }
            if (queue && typeof queue.refresh === 'function') {
                queue.refresh();
            }
        }).catch((err) => {
            if (_inPreviewEdit && !_previewSessionCommitted) {
                setPreviewEditSource(_previewSourceId, _previewStageImageId);
            }
            STATE.sending = false;
            render();
            toast(err.message || '提交失败', 'error');
        });
        } catch (err) {
            if (_inPreviewEdit && !_previewSessionCommitted) {
                setPreviewEditSource(_previewSourceId, _previewStageImageId);
            }
            // Something between the guard and the request threw (a bad
            // prompt, a broken parameter map). The submission must not
            // stay stuck in the "sending" state, or the composer would
            // never accept another prompt.
            STATE.sending = false;
            render();
            toast((err && err.message) || '提交失败', 'error');
        }
    }

    function openConfig(providerId) {
        const config = apiConfig();
        if (!config) return;
        if (providerId) config.openForProvider(providerId);
        else config.open();
    }

    /* ── Bootstrapping ───────────────────────────────────────────────── */

    function init() {
        if (!el('aibBar')) return;
        // OpenTu restores the generation type from the stored preferences
        // before the first paint (ai-generation-preferences-service.ts:564).
        restoreGenerationType();
        loadHistory();
        loadPinned();
        render();

        const config = apiConfig();
        if (config && typeof config.load === 'function') {
            config.load().then(() => render()).catch(() => render());
        }

        // The prompt library lives on the server, so the first load is
        // asynchronous. The bar paints right away with whatever the
        // browser had cached, and the lists are refreshed once the
        // server's answer arrives.
        const store = promptStore();
        if (store && store.ready && typeof store.ready.then === 'function') {
            store.ready.then(() => {
                loadHistory();
                loadPinned();
                render();
                refreshGhost();
            }).catch(() => { /* the store falls back to localStorage */ });
        }

        // 提示词的数据源在 prompt-store 里，而提示词可能在别处被改动 ——
        // 「我的提示词」窗口里编辑、新建、删除，或者发送提示词后写回
        // 服务端。store 每次写完都会广播一个变更事件，订阅它就能在
        // 数据落地的那一刻重画列表，不必刷新整个界面。
        subscribePromptChanges();

        // Keep the bar in sync with the config panel.
        document.addEventListener('magpie:config-changed', () => {
            dd.close();
            render();
        });

        // 窗口拖动改宽窄时给 body 加 .aib-resizing，CSS 据此关掉输入栏
        // left/width 的过渡，让它每帧实时贴着图库中线；停下约 140ms 后
        // 去掉该标记，过渡只留给收起工作区、开助手栏这类一次性切换。
        // 只听 window 的 resize 还不够稳（个别情况下事件会晚于布局），
        // 再用 ResizeObserver 盯住根元素尺寸，双保险。
        let aibResizeTimer = null;
        const markBarResizing = () => {
            if (!document.body) return;
            document.body.classList.add('aib-resizing');
            if (aibResizeTimer) clearTimeout(aibResizeTimer);
            aibResizeTimer = setTimeout(() => {
                document.body.classList.remove('aib-resizing');
            }, 140);
        };
        window.addEventListener('resize', markBarResizing, { passive: true });
        if (typeof ResizeObserver !== 'undefined' && document.documentElement) {
            new ResizeObserver(markBarResizing).observe(document.documentElement);
        }

        // Global shortcuts: "/" focuses the composer when nothing else has focus.
        document.addEventListener('keydown', (event) => {
            const target = event.target;
            const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
            if (typing) return;
            if (event.key === '/' && !event.metaKey && !event.ctrlKey) {
                event.preventDefault();
                focusInput();
            }
        });
    }

    function focusInput() {
        const prompt = el('aibPrompt');
        if (prompt && !prompt.disabled) {
            STATE.focused = true;
            prompt.focus();
            prompt.setSelectionRange(prompt.value.length, prompt.value.length);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.MagpieInputBar = {
        state: STATE,
        render: render,
        submit: submit,
        focus: focusInput,
        // Used by gallery.js: the "填入输入栏" button on an image card fills
        // the composer with that image — as a reference image only, the
        // prompt stays untouched.
        addRefById: addRefById,
        // Preview-edit session: gallery.js sets it only when the user really
        // enters the composer of a specific preview. Adding a reference,
        // dragging a card, preset refill and closing the preview never set it.
        setPreviewEditSource: setPreviewEditSource,
        clearPreviewEditSource: clearPreviewEditSource,
        activeGenerationContext: activeGenerationContext,
        // Used by prompt-presets.js: clicking a saved card fills the composer
        // with its wording AND its reference pictures.
        addRefsByIds: addRefsByIds,
        insertText: insertText,
        // Used by prompt-presets.js: clicking a saved scheme in the
        // workspace's 「提示词」 panel fills the composer with it.
        setPrompt: setPrompt,
        getPrompt: getPromptText,
        insertStyle: insertStyleMention,
        setAttachedStyle: setAttachedStyle,
        refreshStyles: () => ensureStylesLoaded(true),
        // Used by task-queue.js: the "以当前提示词再次生成" / "编辑" buttons
        // fill the composer with a finished task's parameters
        // (OpenTu requestAIInputPrefill).
        prefill: prefill,
        // Used by the canvas 「提示词库」 dropdown (batch-canvas/pickers.js):
        // it lists prompts in the same row shape, and hovering a row should
        // show the same card (full wording + the pictures it produced).
        bindPromptHoverCard: bindPromptHoverCard,
        hidePromptHover: () => promptHover.hide(),
        syncPromptHoverTheme: () => promptHover.syncTheme(),
        // Used by lightbox-edit.js: the region-edit panel's "add reference
        // image" button and its paste handler reuse the composer's own
        // clipboard extraction, limits and library upload instead of
        // growing a second copy of that logic.
        pastedImageFiles: pastedImageFiles,
        maxRefImages: maxRefImages,
        uploadReferenceToLibrary: uploadReferenceToLibrary,
        attachReferenceAsDataUrl: attachReferenceAsDataUrl,
        compressImageBlob: compressImageBlob,
        nameForBlob: nameForBlob,
        // Same scalar snapshot the normal submit() writes into the task row.
        // The region editor uses it so the local edit runs with exactly the
        // size/quality/ratio the user picked in this bar, not a hard-coded 4K.
        outgoingParams: function () {
            var out = {};
            Object.keys(STATE.params || {}).forEach(function (key) {
                var value = STATE.params[key];
                if (value === null || value === undefined || value === '') return;
                if (typeof value === 'object') return;
                if (key === 'params' || key === 'sourceTaskId' || isRouteMetadataKey(key)) return;
                out[key] = value;
            });
            return out;
        },
        keepOriginalEnabled: keepOriginalEnabled,
        REF_MAX_IMAGE_BYTES: REF_MAX_IMAGE_BYTES,
        REF_COMPRESSION_THRESHOLD_BYTES: REF_COMPRESSION_THRESHOLD_BYTES,
    };
})();