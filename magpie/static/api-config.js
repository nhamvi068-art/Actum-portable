/* ═══════════════════════════════════════════════════════════════════ 
   Magpie – AI API Configuration Panel
   1:1 port of OpenTu 1.1.29:
     – settings-dialog.tsx        ← three-column layout, 4 nav views
     – provider-endpoint-panel.tsx ← sd-endpoint-* panel
     – model-pricing-service.ts   ← 价格 section (server-side)
     – model-discovery-dialog.tsx ← api-config-discovery.js
     – TuziAccountPanel.tsx        ← api-config-tuzi.js
     – use-config-store.ts        ← AiConfig shape, encode/decodeChannelModel

   Vanilla JS, no framework, no build step. The server is the source of
   truth; API keys are write-only (the server masks them on read).
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    // ── State ─────────────────────────────────────────────────────────
    const ApiConfigState = {
        view: 'providers',
        providers: [],
        presets: [],
        activePresetId: '',
        selectedProviderId: null,
        selectedPresetId: null,
        // The route the three-column model board should open on, per route
        // type. The board highlights the model that is already configured, so
        // reopening it lands on that model instead of the first vendor.
        selectedPresetRoutes: {},
        // OpenTu `tuziApiEndpointOptions` (settings-dialog.tsx:1238-1240):
        // the published tuzi-api site list, fetched ONCE when the settings
        // window opens (settings-dialog.tsx:1667-1697). It is deliberately
        // *not* per provider – the list is a property of the upstream API,
        // not of the profile being edited. Before this, the panel rendered
        // only the profile's own endpoint list, which is empty until
        // something writes it, so the list stayed blank until 测选 happened
        // to fill it in.
        endpointOptions: [],
        // The measured proxy status of every channel, from
        // `/api/proxy-settings`: the global default plus each channel's
        // EFFECTIVE mode and the probe reason behind it. This is what
        // answers "which route is actually in use" – the user does not
        // have to guess between 跟随系统 and 直连.
        proxyStatus: null,
        // The result of the last 「重新探测全部」 click: one row per
        // channel, so the outcome of a click that touches EVERY channel is
        // visible instead of only the one whose detail panel is open.
        proxyProbeSummary: null,
        // True while a 「重新探测全部」 is in flight, so the link can show
        // that it is working instead of looking inert.
        proxyReprobing: false,
        // True while the initial `/api/tuzi/endpoints` fetch is in flight, so
        // the panel can show a loading row instead of the misleading
        // 「尚未配置端点「 empty state on first paint.
        endpointLoading: false,
        // Set when that fetch failed; the panel then renders the built-in
        // six-site table plus this notice, exactly as OpenTu does after
        // `loadTuziApiEndpointOptions` rejects (settings-dialog.tsx:1681-1692).
        endpointLoadError: '',
        endpointLatencies: {},
        // OpenTu `endpointSelectionMode` (settings-dialog.tsx:1252): 'auto' |
        // 'manual'.
        //
        // OpenTu keeps it as a single piece of state for the whole dialog,
        // NOT per provider and NOT persisted – it resets to 'auto' every time
        // the selected profile changes (settings-dialog.tsx:1741-1743).
        //
        // Magpie stores it WITH the channel instead (`provider.endpointMode`,
        // the `endpoint_mode` column), because the endpoint panel is where
        // the user made the choice: un-checking 「自动选择」 has to survive
        // a switch to another supplier and a reopen of the window.
        endpointSelectionMode: 'auto',
        // OpenTu `customEndpointOptions` (settings-dialog.tsx:1260): the
        // endpoints the user added by hand. They live in React state for the
        // lifetime of the dialog – `ProviderProfile` has no endpoint array
        // field, so closing the dialog loses them (settings-dialog.tsx:1808).
        //
        // Magpie used to persist them in `provider.endpointUrls` (the
        // `endpoint_urls_json` column) because the server read that list as
        // the failover chain. OpenTu's failover comes from the published site
        // list instead (provider-transport.ts:416-436 `getTuziFallbackBaseUrls`),
        // so the storage is gone and the list is session state here too.
        customEndpointOptions: [],
        // OpenTu `selectedEndpointUrl` (settings-dialog.tsx:1255): the origin
        // the user picked. A single value, not a per-provider map – switching
        // profiles re-resolves it from the new profile's base URL
        // (settings-dialog.tsx:1729-1739).
        //
        // Deriving the active row from `provider.baseUrl` instead made
        // look-alike hosts match by prefix and, on repaint, rebuilt the row
        // mid-click.
        selectedEndpointUrl: '',
        // OpenTu `endpointAddError` (settings-dialog.tsx:1798-1806): the
        // reason the last 、 、 press was rejected – 「请输入有效的端点地址。 
        // or 「端点已存在「  Without it a bad address was silently ignored
        // and the user had no idea why nothing happened.
        endpointAddError: '',
        pricingCache: null,
        pricingGroups: [],
        pricingGroup: '',
        pricingFetching: false,
        // Last known per-model benchmark state, keyed by model id
        // ('completed' | 'failed') – drives the status dot in the model rows.
        modelStatus: {},
        // OpenTu `runtimeState.status === 'error'` / `runtimeState.error`
        // (settings-dialog.tsx:2513-2514, 2755-2759) – surfaced as the
        // `--error` model empty state.
        modelFetchError: '',
        collapsedGroups: {},
        // The 自定义模型 form (OpenTu settings-dialog.tsx:3932-4290). The
        // draft is kept in state rather than in the DOM so that switching
        // the model type can reset it to the per-type defaults and the
        // 调用方式 select can be re-rendered with the matching options.
        //
        // NOTE: the draft is seeded lazily (see `currentCustomHttpDraft`)
        // because `CUSTOM_HTTP_DEFAULTS` is declared further down the file – 
        // reading it here would hit the temporal dead zone.
        customModelType: 'image',
        customModelInterfacePreset: 'custom-http',
        customHttpDraft: null,
        customHttpDraftType: null,
        // Whether the 「自定义接口配置」 section is expanded. OpenTu opens it
        // automatically when the user picks 自定义 HTTP API.
        customHttpAdvancedOpen: false,
        discoveryState: null,
        config: {},
        activeModel: '',
        // OpenTu `compactProviderMode` / `compactPresetMode`
        // (settings-dialog.tsx:684-687) – on a single-panel layout the
        // catalogue and the detail are two separate stages, and the detail
        // stage carries a 「返回「 button back to the catalogue.
        compactProviderMode: 'catalog',
        compactPresetMode: 'catalog',
        // The masked secret the server handed us per provider id, and the
        // plaintext the user has typed but the server has not confirmed yet.
        // The API-key input is write-only, so `provider.apiKey` alone cannot
        // represent a half-typed secret: without `pendingKeys` any re-render
        // (view switch, compact stage change) silently threw it away.
        savedKeyMask: {},
        pendingKeys: {},
        // Provider ids whose API key the user deliberately emptied. The
        // key input is write-only, so "the field is blank" is ambiguous:
        // it can mean "the server holds a key I cannot see" (leave it
        // alone) or "I just deleted it" (remove it). OpenTu has no such
        // ambiguity because its draft owns the plaintext
        // (settings-dialog.tsx:2770 – `apiKey: profile.apiKey.trim()`), so
        // an emptied field there really is an empty key. Here the draft
        // only ever holds the server's mask, so the *intent* has to be
        // recorded explicitly when the user clears the field.
        clearedKeys: {},
        // Plaintext keys the server handed back via /api/providers/{id}/secret.
        // Cached per provider so opening the panel, switching views or
        // repainting the row does not re-fetch the secret every time; the
        // 小眼睛 button still reveals the same cached value.
        loadedKeys: {},
        // Per provider id: the pricing URL we last derived from the API
        // 地址. Used to tell an "auto" pricing URL (still ours) from one
        // the user typed by hand (which we must not overwrite).
        autoPricingUrls: {},
        // True while the 测选 request is in flight. The probe takes a while
        // (it has to reach every endpoint), so the panel shows a spinner and
        // the rows show a "测速中" placeholder instead of looking frozen.
        speedTesting: false,
        meta: {
            providerTypes: [],
            authTypes: ['bearer', 'header', 'query', 'custom'],
            imageApiCompatibility: [],
            capabilities: ['image', 'video', 'text', 'audio'],
        },
        loaded: false,
        dirty: false,
    };

    const CHANNEL_MODEL_SEPARATOR = '::';
    const LOCAL_CACHE_KEY = 'magpie_ai_config';

    // The built-in model preset name (mirrors LibraryDB.DEFAULT_PRESET_NAME).
    // Used as the fallback in the 预设名称 field so the seeded preset always
    // reads as 「默认方案。 rather than a blank/unnamed row.
    const DEFAULT_PRESET_NAME = '默认方案';

    const DEFAULT_CAPABILITIES = {
        supportsModelsEndpoint: true,
        supportsText: true,
        supportsImage: true,
        supportsVideo: false,
        supportsAudio: false,
        supportsTools: false,
    };

    // OpenTu ROUTE_LABELS (settings-dialog.tsx:143-148) – the short labels
    // used by the preset route cards.
    const ROUTE_LABELS = {
        image: '图片', video: '视频', text: '文本', audio: '音频', segment: '智能识别',
    };

    // OpenTu MODEL_GROUP_LABELS (settings-dialog.tsx:149-154) – the titles of
    // the collapsible model groups inside the provider detail panel.
    const MODEL_GROUP_LABELS = {
        image: '图片模型', video: '视频模型', text: '文本模型', audio: '音频模型',
    };

    // The short capability labels are only used by the custom-model `<select>`
    // (模型类型) – MODEL_TYPE_LABELS in model-discovery-utils.ts:8-14.
    const MODEL_TYPE_LABELS = {
        image: '图片', video: '视频', audio: '音频', text: '文本',
    };

    // OpenTu MODEL_SUMMARY_GROUP_ORDER (settings-dialog.tsx:217-222) – the
    // display order of the model groups in the provider detail panel. The
    // discovery dialog keeps its own tab order (DISCOVERY_TYPE_ORDER below).
    const MODEL_TYPE_ORDER = ['text', 'image', 'video', 'audio'];

    // The type filter in the discovery dialog leads with 全部, mirroring
    // MODEL_TYPE_LABELS there (settings-dialog.tsx:253-269).
    const DISCOVERY_TYPE_ORDER = ['all', 'image', 'video', 'audio', 'text'];

    const AUTH_TYPE_LABELS = {
        bearer: 'Bearer Token',
        header: 'Header 多' ,
        query: 'URL 参数',
        custom: '自定义' ,
    };

    const PROVIDER_TYPE_LABELS = {
        'openai-compatible': 'OpenAI 兼容',
        'gemini-compatible': 'Gemini 兼容',
        'anthropic-compatible': 'Anthropic 兼容',
        custom: '自定义接入' ,
    };

    // 供应商类型 ← 协议格式。与 magpie/api_config.py 的 
    // PROVIDER_TYPE_TO_API_FORMAT 保持一致。 
    const PROVIDER_TYPE_TO_API_FORMAT = {
        'openai-compatible': 'openai',
        'gemini-compatible': 'gemini',
        'anthropic-compatible': 'anthropic',
        custom: 'openai',
    };

    // 各协议的默认地址。换供应商类型时地址要跟着走 —– 
    // 选了 Claude 却还指着 OpenAI 的地址，请求会被打回「 
    const API_FORMAT_DEFAULT_BASE_URL = {
        openai: 'https://api.tu-zi.com',
        gemini: 'https://generativelanguage.googleapis.com',
        anthropic: 'https://api.anthropic.com',
    };

    /**
     * 换供应商类型 = 换协议」 
     *
     * 返回合并后的 {providerType, apiFormat, baseUrl}、 
     *
     * 地址只在**还是默认值 *的时候才跟着换 —– 用户自己填过地址的 
     * 供应商，把地址冲掉等于把他配好的中转网关抹了。 
     */
    function providerTypeChanged(provider, nextType) {
        const current = provider || {};
        const type = nextType || 'openai-compatible';
        const apiFormat = PROVIDER_TYPE_TO_API_FORMAT[type] || 'openai';
        const target = API_FORMAT_DEFAULT_BASE_URL[apiFormat] || '';
        const currentFormat = PROVIDER_TYPE_TO_API_FORMAT[current.providerType]
            || current.apiFormat || 'openai';
        const currentDefault = API_FORMAT_DEFAULT_BASE_URL[currentFormat] || '';

        let baseUrl = current.baseUrl || '';
        // The stored address of an `openai` channel is normalized on save
        // (`normalizeModelApiBaseUrl` appends `/v1`), so the plain default
        // does not match it literally any more. Compare the normalized forms
        // instead – otherwise switching a default TuZi channel to Claude
        // would keep the TuZi address and silently talk to the wrong API.
        if (!baseUrl || isDefaultBaseUrlForFormat(baseUrl, currentFormat, currentDefault)) {
            baseUrl = target;
        }
        return {
            providerType: type,
            apiFormat: apiFormat,
            baseUrl: baseUrl,
        };
    }

    // Whether an address is still the *default* address of a protocol – 
    // i.e. the user never typed one of their own.
    function isDefaultBaseUrlForFormat(baseUrl, apiFormat, defaultBaseUrl) {
        const value = String(baseUrl || '').trim();
        if (!value) return true;
        const target = String(defaultBaseUrl || '').trim();
        if (!target) return false;
        if (value === target) return true;
        // The `openai` default is stored normalized (with `/v1`), so compare
        // the normalized forms of both sides.
        if (apiFormat === 'openai') {
            return normalizeModelApiBaseUrl(value, apiFormat) ===
                normalizeModelApiBaseUrl(target, apiFormat);
        }
        return false;
    }

    // OpenTu CUSTOM_MODEL_INTERFACE_PRESETS (settings-dialog.tsx:269-405) – 
    // the 调用方式 options of the custom-model panel. Each preset names the
    // protocol the request follows, the path it is submitted to and the
    // polling path (when the upstream answers asynchronously).
    //
    // `modelType: 'any'` means the preset is offered for every model type.
    const CUSTOM_MODEL_INTERFACE_PRESETS = {
        'custom-http': {
            label: '自定义 HTTP API',
            modelType: 'any',
            protocol: 'custom-http',
            requestSchema: 'custom-http',
            responseSchema: 'custom-http.image',
            submitPath: '/images/generations',
            description: '为这个模型单独配置请求地址、请求体和返回字段，不走站内固定模型识别。' ,
        },
        'openai-chat-completions': {
            label: 'OpenAI 文本对话调用',
            modelType: 'text',
            protocol: 'openai.chat.completions',
            requestSchema: 'openai.chat.messages',
            responseSchema: 'openai.chat.choices',
            submitPath: '/chat/completions',
            description: '复用站内文本模型调用：POST /chat/completions，自动传入模型、消息和提示词。' ,
        },
        'openai-chat-vision': {
            label: 'OpenAI 多模态文本调用' ,
            modelType: 'text',
            protocol: 'openai.chat.completions',
            requestSchema: 'openai.chat.messages',
            responseSchema: 'openai.chat.choices',
            submitPath: '/chat/completions',
            description: '复用站内多模态文本调用：自动传入文本和参考图片。' ,
            metadata: {
                text: {
                    supportsImageInput: true,
                    imageInputMode: 'openai-image_url',
                    maxImageCount: 6,
                },
            },
        },
        'tuzi-image-edit-json': {
            label: 'Tuzi 图片生成/编辑调用',
            modelType: 'image',
            protocol: 'openai.images.edits',
            requestSchema: 'tuzi.image.gpt-edit-json',
            responseSchema: 'openai.image.data',
            submitPath: '/images/edits',
            description: '复用站内 Tuzi 图片调用：自动传入提示词、参考图、尺寸和画质。' ,
        },
        'openai-image-generation-json': {
            label: 'OpenAI 图片生成/编辑调用',
            modelType: 'image',
            protocol: 'openai.images.generations',
            requestSchema: 'openai.image.gpt-generation-json',
            responseSchema: 'openai.image.data',
            submitPath: '/images/generations',
            description: '复用站内 OpenAI 图片调用：文生图走 generations，有参考图时自动走 edits。' ,
        },
        'openai-image-edit-form': {
            label: 'OpenAI 图片编辑调用',
            modelType: 'image',
            protocol: 'openai.images.edits',
            requestSchema: 'openai.image.gpt-edit-form',
            responseSchema: 'openai.image.data',
            submitPath: '/images/edits',
            description: '复用站内 OpenAI 图片编辑调用：自动上传参考图、蒙版并传入编辑参数。' ,
        },
        'async-image-task': {
            label: '异步图片任务调用',
            modelType: 'image',
            protocol: 'openai.async.media',
            requestSchema: 'openai.async.image.form',
            responseSchema: 'openai.async.task',
            submitPath: '/videos',
            pollPathTemplate: '/videos/{taskId}',
            description: '复用站内异步图片任务：提交后自动查询任务状态并取回图片。' ,
        },
        'openai-async-video': {
            label: 'OpenAI 异步视频调用',
            modelType: 'video',
            protocol: 'openai.async.video',
            requestSchema: 'openai.video.form-input-reference',
            responseSchema: 'openai.async.task',
            submitPath: '/videos',
            pollPathTemplate: '/videos/{taskId}',
            description: '复用站内通用视频调用：自动传入提示词、参考图、尺寸和时长并轮询结果。' ,
        },
        'kling-video': {
            label: 'Kling 视频调用',
            modelType: 'video',
            protocol: 'kling.video',
            requestSchema: 'kling.video.auto-action-json',
            responseSchema: 'kling.video.task',
            submitPath: '/kling/v1/videos/{action}',
            pollPathTemplate: '/kling/v1/videos/{action}/{taskId}',
            description: '复用站内 Kling 视频调用和任务查询方式。' ,
        },
        'seedance-video': {
            label: 'Seedance 视频调用',
            modelType: 'video',
            protocol: 'seedance.task',
            requestSchema: 'seedance.video.form-auto',
            responseSchema: 'seedance.video.task',
            submitPath: '/videos',
            pollPathTemplate: '/videos/{taskId}',
            description: '复用站内 Seedance 视频调用和任务查询方式。' ,
        },
        'happyhorse-video': {
            label: 'HappyHorse 视频调用',
            modelType: 'video',
            protocol: 'happyhorse.video',
            requestSchema: 'happyhorse.video.json',
            responseSchema: 'happyhorse.video.task',
            submitPath: '/videos',
            pollPathTemplate: '/videos/{taskId}',
            description: '复用站内 HappyHorse 视频调用和任务查询方式。' ,
        },
        'tuzi-suno-music': {
            label: 'Suno 音乐/歌词调用',
            modelType: 'audio',
            protocol: 'tuzi.suno.music',
            requestSchema: 'tuzi.suno.music.submit',
            responseSchema: 'tuzi.suno.task',
            submitPath: '/suno/submit/music',
            pollPathTemplate: '/suno/fetch/{taskId}',
            baseUrlStrategy: 'trim-v1',
            description: '复用站内 Suno 调用：自动提交音乐或歌词任务并轮询结果。' ,
            metadata: {
                audio: {
                    submitPathByAction: {
                        music: '/suno/submit/music',
                        lyrics: '/suno/submit/lyrics',
                    },
                },
            },
        },
    };

    // OpenTu DEFAULT_CUSTOM_MODEL_PRESET_BY_TYPE (settings-dialog.tsx:407-415)
    const DEFAULT_CUSTOM_MODEL_PRESET_BY_TYPE = {
        text: 'custom-http',
        image: 'custom-http',
        video: 'custom-http',
        audio: 'custom-http',
    };

    // The presets offered for a given model type (settings-dialog.tsx:530-540).
    function customModelPresetOptions(modelType) {
        return Object.keys(CUSTOM_MODEL_INTERFACE_PRESETS).filter((key) => {
            const preset = CUSTOM_MODEL_INTERFACE_PRESETS[key];
            return preset.modelType === 'any' || preset.modelType === modelType;
        });
    }

    // OpenTu CUSTOM_HTTP_DEFAULTS (settings-dialog.tsx:432-528) – the starting
    // point of the 自定义接口配置 form for each model type. Switching the model
    // type resets the draft to these values.
    const CUSTOM_HTTP_DEFAULTS = {
        text: {
            method: 'POST',
            bodyType: 'json',
            submitPath: '/chat/completions',
            bodyTemplate: JSON.stringify({ model: '{{model}}', messages: '{{messages}}' }, null, 2),
            formFieldsTemplate: '[]',
            headersTemplate: '{}',
            responsePath: 'choices.0.message.content',
            pollPath: '',
            taskIdPath: 'task_id',
            statusPath: 'status',
            pollResultPath: 'result.text',
            errorPath: 'error.message',
        },
        image: {
            method: 'POST',
            bodyType: 'json',
            submitPath: '/images/generations',
            bodyTemplate: JSON.stringify({
                model: '{{model}}',
                prompt: '{{prompt}}',
                size: '{{size}}',
            }, null, 2),
            formFieldsTemplate: JSON.stringify([
                { name: 'model', value: '{{model}}' },
                { name: 'prompt', value: '{{prompt}}' },
                { name: 'image', value: '{{images}}', kind: 'file-list' },
            ], null, 2),
            headersTemplate: '{}',
            responsePath: 'data.*.url',
            pollPath: '',
            taskIdPath: 'task_id',
            statusPath: 'status',
            pollResultPath: 'result.url',
            errorPath: 'error.message',
        },
        video: {
            method: 'POST',
            bodyType: 'json',
            submitPath: '/videos',
            bodyTemplate: JSON.stringify({
                model: '{{model}}',
                prompt: '{{prompt}}',
                image: '{{image}}',
                size: '{{size}}',
                duration: '{{duration}}',
            }, null, 2),
            formFieldsTemplate: '[]',
            headersTemplate: '{}',
            responsePath: 'url',
            pollPath: '',
            taskIdPath: 'task_id',
            statusPath: 'status',
            pollResultPath: 'result.url',
            errorPath: 'error.message',
        },
        audio: {
            method: 'POST',
            bodyType: 'json',
            submitPath: '/audio/generations',
            bodyTemplate: JSON.stringify({
                model: '{{model}}',
                prompt: '{{prompt}}',
                title: '{{params.title}}',
                tags: '{{params.tags}}',
            }, null, 2),
            formFieldsTemplate: '[]',
            headersTemplate: '{}',
            responsePath: 'clips.*.audio_url',
            pollPath: '',
            taskIdPath: 'task_id',
            statusPath: 'status',
            pollResultPath: 'clips.*.audio_url',
            errorPath: 'error.message',
        },
    };

    // The label of the 文本/图片/– return-field, per model type
    // (settings-dialog.tsx:4140-4158).
    function customHttpResponsePathLabel(modelType) {
        if (modelType === 'text') return '文本返回字段';
        if (modelType === 'image') return '图片 URL 返回字段';
        if (modelType === 'video') return '视频 URL 返回字段';
        return '音频 URL 返回字段';
    }

    // OpenTu IMAGE_API_COMPATIBILITY_META (settings-dialog.tsx:254-270).
    const IMAGE_API_COMPATIBILITY_LABELS = {
        auto: '自动',
        'openai-gpt-image': 'OpenAI GPT Image',
        'tuzi-gpt-image': 'Tuzi GPT 兼容',
        'openai-compatible-basic': 'OpenAI-compatible 通用兼容（兜底）',
    };

    // The proxy mode of a channel (magpie/image_http.py).
    //
    //   auto   – measure once, use the route that works, remember it
    //   system – the system proxy variables are read back
    //   off    – a direct connection; the system proxy variables are ignored
    //
    // `auto` is the DEFAULT and the only mode a normal user needs. The
    // right answer depends on the MACHINE, not on the app: on a Clash
    // that sends the host through a "direct" rule the direct connection
    // is faster, while on a machine behind a proxy only the proxy works
    // at all. The app measures it instead of asking the user to know it.
    //
    // The other two are escape hatches for when the measurement is wrong
    // – a WAF answering 403 on the probe can make `auto` pick the wrong
    // route, and only the user knows the real answer.
    //
    // The old `custom` mode (an address typed into a separate 代理地址
    // field) is gone – OpenTu has no provider-level proxy at all, and a
    // half-configured custom proxy was a silent failure mode.
    const PROXY_MODE_LABELS = {
        auto: '自动（推荐）',
        system: '跟随系统代理（高级）',
        off: '直连（高级）',
    };

    // The per-channel extra position: follow the global default.
    const PROXY_MODE_INHERIT = 'inherit';
    const PROXY_MODE_INHERIT_LABEL = '继承全局设置';

    /**
     * The effective proxy mode of a channel.
     *
     * `auto` / `system` / `off` are the three positions. `inherit` (and an
     * empty value) means the global default decides. A historical
     * `custom` – a channel that once carried a 代理地址 – has no address
     * to fall back to any more, so it is degraded to `off` (a direct
     * connection) rather than silently inheriting a *different* proxy
     * than the one it was configured with. Anything else (including an
     * empty value on a fresh channel) becomes `auto`.
     */
    function normalizeProxyMode(mode) {
        const value = String(mode || '').trim().toLowerCase();
        if (value === 'auto') return 'auto';
        if (value === 'off') return 'off';
        if (value === 'system') return 'system';
        if (value === 'custom') return 'off';
        if (value === 'inherit') return PROXY_MODE_INHERIT;
        return 'auto';
    }

    // The label of a mode, including the `inherit` position.
    function proxyModeLabel(mode) {
        const value = normalizeProxyMode(mode);
        if (value === PROXY_MODE_INHERIT) return PROXY_MODE_INHERIT_LABEL;
        return PROXY_MODE_LABELS[value] || PROXY_MODE_LABELS.auto;
    }

    // The endpoint selection mode of a channel: 'auto' (the 「自动选择」 
    // position) or 'manual' (a hand-picked endpoint).
    //
    // Unlike OpenTu, which keeps the mode in React state and resets it to
    // 'auto' whenever the selected profile changes (settings-dialog.tsx:1741
    // -1743), the mode is stored WITH the channel here. The endpoint panel
    // is where the user made the choice, so it has to survive a reopen of the
    // window – otherwise un-checking 「自动选择」 was undone by the next
    // visit.
    function normalizeEndpointMode(mode) {
        const value = String(mode || '').trim().toLowerCase();
        return value === 'manual' ? 'manual' : 'auto';
    }

    // OpenTu's VIEW_SECTIONS (settings-dialog.tsx:200-205) minus 画布显示 and
    // 语音播放, which Magpie does not implement – there is no canvas or
    // speech-playback surface to configure.
    const NAV_ITEMS = [
        { key: 'providers', label: '供应商'  },
        { key: 'presets', label: '模型预设' },
        { key: 'pixso', label: 'Pixso 联动' },
    ];

    // 「Tuzi 账户「 is NOT part of the default navigation. OpenTu only prepends
    // it when `tuziMode` is on (settings-dialog.tsx:1180-1182), which requires
    // the dialog to be embedded in a Tuzi host – `isTuziEmbeddedMode() ||
    // isLocalTuziSession() || (tuziEmbeddedConfig.enabled && window.parent
    // !== window)` (tsx:1149-1154). Magpie is a standalone app that is never
    // framed by a Tuzi host, so the section stays hidden exactly like the
    // reference does for a normal (non-embedded) install.
    const TUZI_ACCOUNT_SECTION = { key: 'tuzi-account', label: 'Tuzi 账户' };

    function isTuziEmbeddedMode() {
        try {
            if (window.parent !== window) return true;
            if (window.self !== window.top) return true;
            return !!(
                window.TUZI_EMBEDDED_CONFIG && window.TUZI_EMBEDDED_CONFIG.enabled
            );
        } catch (e) {
            // Cross-origin parent access throws – that itself means framed.
            return true;
        }
    }

    function settingsSections() {
        return isTuziEmbeddedMode()
            ? [TUZI_ACCOUNT_SECTION].concat(NAV_ITEMS)
            : NAV_ITEMS;
    }

    const AVATAR_TONES = ['amber', 'sky', 'mint', 'rose', 'violet'];

    // The seeded default channel (defaults.py ← provider_id "default") is
    // OpenTu's LEGACY_DEFAULT_PROVIDER_PROFILE_ID, the only profile that
    // carries the 「默认。 tag in the sidebar.
    const DEFAULT_PROVIDER_ID = 'default';

    // OpenTu TUZI_PROVIDER_DEFAULT_BASE_URL (settings-manager.ts:83). It is
    // the address the default channel is seeded with and the placeholder the
    // API 地址 field shows – mirrors ``api_config.DEFAULT_MODEL_API_BASE_URL``
    // on the server.
    const TUZI_PROVIDER_DEFAULT_BASE_URL = 'https://api.tu-zi.com/v1';

    // The built-in Tuzi profile ids (OpenTu's TUZI_ORIGINAL / MIX / CODEX /
    // BUSINESS ids plus the legacy default). Together with the
    // `tuzi-managed-*` prefix they form the MANAGED set
    // (provider-toggle-utils.ts:10-24 `BUILT_IN_TUZI_PROVIDER_IDS`): the
    // profiles the app owns, which cannot be deleted.
    //
    // This list decides the managed set only. The endpoint panel is gated on
    // the API ADDRESS alone (isTuziProviderProfile ← isTrustedTuziApiBaseUrl).
    const TUZI_PROVIDER_PROFILE_IDS = [
        DEFAULT_PROVIDER_ID,          // 'legacy-default'
        'tuzi-origin',
        'tuzi-mix',
        'tuzi-codex',
        'tuzi-business',
    ];

    // TUZI_API_FALLBACK_ENDPOINTS + TUZI_API_REQUEST_ID_CORS_ENDPOINTS
    // (tuzi-api-endpoints.ts:12-61), reduced to origins.
    const TUZI_TRUSTED_API_ORIGINS = [
        'https://api.tu-zi.com',
        'https://apius.tu-zi.com',
        'https://apicdn.tu-zi.com',
        'https://api.sydney-ai.com',
        'https://api.ourzhishi.top',
        'https://apisz.ourzhishi.top',
        'https://bus.tu-zi.com',
        'https://bus2.tu-zi.com',
        'https://bus3.tu-zi.com',
        'https://business.tu-zi.com',
    ];

    // TUZI_API_FALLBACK_ENDPOINTS (tuzi-api-endpoints.ts:35-60), the built-in
    // site table OpenTu paints when `/api/status` cannot be read
    // (settings-dialog.tsx:1686-1691). Mirrors `tuzi.TUZI_API_FALLBACK_ENDPOINTS`
    // on the server; the ids must stay identical because the same table is
    // used by the server-side failover chain.
    const TUZI_API_FALLBACK_ENDPOINTS = [
        { id: 'tuzi-primary', name: '主站点', origin: 'https://api.tu-zi.com', description: '主站点' },
        { id: 'tuzi-backup-1-cdn', name: '备用站点1-cdn', origin: 'https://apius.tu-zi.com', description: '备用站点' },
        { id: 'tuzi-backup-2-cdn', name: '备用站点 2-cdn', origin: 'https://apicdn.tu-zi.com', description: 'cdn站' },
        { id: 'tuzi-us', name: '美国地址（无前端）-cdn', origin: 'https://api.sydney-ai.com', description: '无前端地址（代理商用）' },
        { id: 'tuzi-guangzhou', name: '广州地址（无前端）', origin: 'https://api.ourzhishi.top', description: '广州地址' },
        { id: 'tuzi-shenzhen', name: '深圳地址（无前端）', origin: 'https://apisz.ourzhishi.top', description: '深圳地址' },
    ];

    // normalizeTuziApiEndpointUrl (tuzi-api-endpoints.ts:66-80) – trim, drop
    // trailing slashes, and reduce a bare host to its origin.
    function normalizeTuziApiEndpointUrl(url) {
        const trimmed = String(url || '').trim().replace(/\/+$/, '');
        if (!trimmed) return '';
        try {
            return new URL(
                /^[a-z][a-z\d+\-.]*:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed
            ).origin;
        } catch (e) {
            return trimmed;
        }
    }

    function isTrustedTuziApiBaseUrl(url) {
        const origin = normalizeTuziApiEndpointUrl(url);
        return !!origin && TUZI_TRUSTED_API_ORIGINS.indexOf(origin) !== -1;
    }

    // OpenTu isTuziProviderProfile (settings-dialog.tsx:187-194) is the gate
    // for the endpoint panel (settings-dialog.tsx:3459). It is true when EITHER
    //
    //   – the profile id is one of the built-in Tuzi ids,
    //   – the profile id carries the `tuzi-managed-` prefix, or
    //   – the API 地址 resolves to a trusted Tuzi origin.
    //
    // The address check alone is not enough: a freshly added channel starts
    // with an empty address, and in the reference it still shows the panel
    // – empty, waiting for the user to type an endpoint into it. Hiding the
    // panel in that state leaves no way to add one at all, because the panel
    // IS the place endpoints are added.
    function isTuziProviderProfile(provider) {
        if (!provider) return false;
        return TUZI_PROVIDER_PROFILE_IDS.indexOf(provider.id) !== -1 ||
            isTuziManagedProviderProfileId(provider.id) ||
            isTrustedTuziApiBaseUrl(provider.baseUrl);
    }

    // Whether the provider detail shows the endpoint panel.
    //
    // OpenTu gates it on `isTuziProviderProfile` alone
    // (settings-dialog.tsx:3500 `isSelectedTuziProfile ? – : null`): a
    // hand-added channel NEVER sees the panel, because the panel lists the
    // *published tuzi-api sites* – the fallback nodes of the TuZi gateway.
    // Offering them under a third-party supplier would list endpoints that
    // supplier does not serve.
    //
    // Magpie used to widen the gate to every non-`tuzi-managed-*` channel so
    // that a custom gateway could keep a failover chain. That chain was the
    // Magpie-only `provider.endpointUrls` field, which is gone – the custom
    // half of the list is now session state, exactly like OpenTu's
    // `customEndpointOptions`.
    function shouldShowEndpointPanel(provider) {
        return isTuziProviderProfile(provider);
    }

    // ── Helpers ───────────────────────────────────────────────────────

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function el(id) { return document.getElementById(id); }

    function apiFetch(url, options) {
        return fetch(url, Object.assign({
            headers: { 'Content-Type': 'application/json' },
        }, options || {})).then((res) => {
            if (!res.ok) {
                return res.json().catch(() => ({})).then((data) => {
                    const err = new Error(data.detail || ('请求失败 (' + res.status + ')'));
                    // Keep the status around: some callers need to tell a
                    // "not found" apart from a genuine server failure.
                    err.status = res.status;
                    throw err;
                });
            }
            return res.json();
        });
    }

    /* The one endpoint that hands out a plaintext credential.

       The server refuses the request unless the caller says it really
       wants the secret — a web page (or a script on the machine) that
       happens to know the URL does not send the header, so it gets
       nothing back. */
    function secretFetch(url) {
        return fetch(url, {
            headers: { 'X-Magpie-Secret': '1' },
        }).then((res) => {
            if (!res.ok) {
                return res.json().catch(() => ({})).then((data) => {
                    const err = new Error(data.detail || ('请求失败 (' + res.status + ')'));
                    err.status = res.status;
                    throw err;
                });
            }
            return res.json();
        });
    }

    // OpenTu use-config-store.ts:419-433
    function encodeChannelModel(channelId, model) {
        return channelId + CHANNEL_MODEL_SEPARATOR + String(model || '').trim();
    }
    function decodeChannelModel(value) {
        const index = String(value || '').indexOf(CHANNEL_MODEL_SEPARATOR);
        if (index < 0) return null;
        return {
            channelId: value.slice(0, index),
            model: value.slice(index + CHANNEL_MODEL_SEPARATOR.length),
        };
    }
    function modelOptionName(value) {
        const decoded = decodeChannelModel(value);
        return decoded ? decoded.model : value;
    }

    // OpenTu use-config-store.ts:161-167 guessCapability
    const VIDEO_KEYWORDS = ['video', 'sora', 'veo', 'kling', 'wan', 'hailuo'];
    const AUDIO_KEYWORDS = ['audio', 'tts', 'speech', 'voice', 'music', 'sound'];
    const IMAGE_KEYWORDS = ['seedream', 'gpt-image', 'image', 'nano-banana',
        'dall-e', 'dalle', 'imagen', 'flux', 'sdxl', 'stable-diffusion', 'midjourney'];

    function guessCapability(name) {
        const value = String(name || '').toLowerCase();
        if (VIDEO_KEYWORDS.some((k) => value.includes(k))) return 'video';
        if (AUDIO_KEYWORDS.some((k) => value.includes(k))) return 'audio';
        if (IMAGE_KEYWORDS.some((k) => value.includes(k))) return 'image';
        return 'text';
    }

    // OpenTu use-config-store.ts:322-334 normalizeChannelModels
    function normalizeChannelModels(models) {
        const seen = new Set();
        const result = [];
        (models || []).forEach((item) => {
            const name = (typeof item === 'string' ? item : (item.name || '')).trim();
            if (!name) return;
            const capability = typeof item === 'string'
                ? guessCapability(name)
                : (item.capability || guessCapability(name));
            const identity = capability + '::' + name;
            if (seen.has(identity)) return;
            seen.add(identity);
            const entry = { name: name, capability: capability };
            if (typeof item !== 'string') {
                if (item.script) entry.script = item.script;
                // The inline custom-model panel may attach a display name and a
                // description; keep them so the row can render them (OpenTu
                // renders both under the model id – tsx:4250-4274).
                if (item.label) entry.label = item.label;
                if (item.description) entry.description = item.description;
                // The interface binding (protocol / submit path / request
                // template) must survive the round-trip: without it a custom
                // interface would fall back to the built-in routes.
                if (item.binding && typeof item.binding === 'object' &&
                    item.binding.submitPath) {
                    entry.binding = item.binding;
                }
                // The metadata the built-in catalogue knows about a model.
                // The model discovery merges it into the discovered models
                // (``api-config-discovery.js`` ``sortModels``), but the
                // normalisation rebuilt the entry from scratch and threw
                // it away – a discovered Nano Banana 2.1 then showed up
                // without its description, its tags or its recommended
                // score (OpenTu ``runtime-model-discovery.ts:1294-1340``,
                // where the static contract always wins).
                if (item.shortLabel) entry.shortLabel = item.shortLabel;
                if (item.shortCode) entry.shortCode = item.shortCode;
                if (item.isVip != null) entry.isVip = item.isVip;
                if (Array.isArray(item.tags)) entry.tags = item.tags.slice();
                if (item.recommendedScore != null) {
                    entry.recommendedScore = item.recommendedScore;
                }
            }
            result.push(entry);
        });
        return result;
    }

    function defaultBaseUrlForApiFormat(apiFormat) {
        if (apiFormat === 'gemini') return 'https://generativelanguage.googleapis.com';
        if (apiFormat === 'anthropic') return 'https://api.anthropic.com';
        return 'https://api.tu-zi.com';
    }

    // ── Endpoint panel · ported from OpenTu ──────────────────────────
    //
    // `provider-base-url.ts :: normalizeModelApiBaseUrl` – the API base URL
    // always ends in `/v1`, with `/models` peeled off first and plain-HTTP
    // tu-zi hosts upgraded to HTTPS. `defaultBaseUrlForApiFormat` above
    // supplies the empty-string default for the gemini flavour (a Magpie
    // extension; OpenTu's is a single hard-coded constant).
    function normalizeTuziScheme(baseUrl) {
        const match = baseUrl.match(/^http:\/\/([^/?#]+)/i);
        if (!match) return baseUrl;
        const hostname = match[1].split(':')[0].toLowerCase();
        if (hostname === 'tu-zi.com' || hostname.endsWith('.tu-zi.com')) {
            return baseUrl.replace(/^http:\/\//i, 'https://');
        }
        return baseUrl;
    }

    function normalizeModelApiBaseUrl(baseUrl, apiFormat) {
        const trimmed = String(baseUrl || '').trim();
        if (!trimmed) return defaultBaseUrlForApiFormat(apiFormat) + '/v1';
        let normalized = normalizeTuziScheme(trimmed.replace(/\/+$/, ''));
        normalized = normalized.replace(/\/models$/i, '');
        if (!/\/v1$/i.test(normalized)) normalized = normalized + '/v1';
        return normalized;
    }

    // `provider-endpoint-utils.ts :: normalizeEndpointUrl` – an endpoint is a
    // bare origin (`https://api.tu-zi.com`), never a `/v1` API base URL. A
    // scheme-less value is read as https, and a lone `/` pathname is dropped.
    function normalizeEndpointUrl(url) {
        const trimmed = String(url || '').trim();
        if (!trimmed) return normalizeModelApiBaseUrl('');
        const withoutTrailingSlash = trimmed.replace(/\/+$/, '');
        const withScheme = /^[a-z][a-z\d+\-.]*:\/\//i.test(withoutTrailingSlash)
            ? withoutTrailingSlash
            : 'https://' + withoutTrailingSlash;
        const match = withScheme.match(/^([a-z][a-z\d+\-.]*:\/\/[^/?#]+)(\/[^?#]*)?/i);
        if (!match) return withoutTrailingSlash;
        const pathname = (match[2] || '').replace(/\/+$/, '');
        return match[1] + (pathname === '/' ? '' : pathname);
    }

    // `normalizeEndpointApiBaseUrl` – endpoint origin in, API base URL out.
    function normalizeEndpointApiBaseUrl(url) {
        return normalizeModelApiBaseUrl(normalizeEndpointUrl(url));
    }

    // Mirrors `pricing.derive_pricing_url` on the server: the pricing
    // endpoint lives under `/api/pricing` on the same host as the API.
    // `https://api.tu-zi.com/v1` ← `https://api.tu-zi.com/api/pricing`.
    function derivePricingUrl(baseUrl) {
        const normalized = String(baseUrl || '').trim();
        if (!normalized) return '';
        const match = normalized.match(/^(https?:\/\/[^/?#]+)/i);
        if (!match) return '';
        return match[1].replace(/\/+$/, '') + '/api/pricing';
    }

    // Keep the 模型价格 URL in sync with the API 地址.
    //
    // The pricing endpoint is derived from the API host, so typing an API
    // address should fill the pricing field too. We only overwrite the
    // pricing URL while it is still "auto" – either empty or exactly what we
    // last derived. Once the user types their own pricing URL it is left
    // alone, so a manual (or a different-host) pricing endpoint survives
    // later edits of the API address.
    function syncPricingUrlFromBase(provider, baseUrl) {
        const derived = derivePricingUrl(baseUrl);
        const previous = ApiConfigState.autoPricingUrls[provider.id] || '';
        const current = String(provider.pricingUrl || '').trim();
        const isAuto = !current || current === previous;
        ApiConfigState.autoPricingUrls[provider.id] = derived;
        if (!isAuto) return current;
        provider.pricingUrl = derived;
        const pricingInput = el('sdPPricingUrl');
        if (pricingInput) pricingInput.value = derived;
        // The 获取价格 button is disabled while the pricing URL is empty.
        const fetchBtn = el('sdFetchPricing');
        if (fetchBtn && !ApiConfigState.pricingFetching) fetchBtn.disabled = !derived;
        return derived;
    }

    // OpenTu use-config-store.ts:517-522 buildApiUrl
    function buildApiUrl(baseUrl, path) {
        const normalized = String(baseUrl || '').trim().replace(/\/+$/, '');
        if (!normalized) return '';
        const apiBase = normalized.toLowerCase().endsWith('/v1') ? normalized : normalized + '/v1';
        return apiBase + path;
    }

    // OpenTu channel-editor-drawer.tsx:63-67 changeApiFormat
    function changeApiFormat(draft, apiFormat) {
        const current = String(draft.baseUrl || '').trim();
        const isDefault = !current || current === defaultBaseUrlForApiFormat(draft.apiFormat);
        return Object.assign({}, draft, {
            apiFormat: apiFormat,
            baseUrl: isDefault ? defaultBaseUrlForApiFormat(apiFormat) : draft.baseUrl,
        });
    }

    function findProvider(id) {
        return ApiConfigState.providers.find((p) => p.id === id) || null;
    }

    function selectedProvider() {
        return findProvider(ApiConfigState.selectedProviderId);
    }

    // OpenTu `handleSelectProfile` (settings-dialog.tsx:810-826) plus the
    // effect at settings-dialog.tsx:1729-1739: switching the selected profile
    // re-resolves the selected endpoint against the NEW profile's base URL.
    //
    // OpenTu ALSO resets the mode to 'auto' on a profile change
    // (settings-dialog.tsx:1741-1743), and Magpie used to mirror that.
    //
    // Here the mode is read from the channel instead: it is stored WITH the
    // channel, so every profile keeps its own position of the 「自动选择」 
    // box. Forcing 'auto' here undid the user's choice the moment they
    // switched to another supplier and back – and on the first paint, since
    // the panel opened on 'auto' whatever the channel said.
    function selectProvider(providerId) {
        if (ApiConfigState.selectedProviderId === providerId) return;
        ApiConfigState.selectedProviderId = providerId;
        const provider = selectedProvider();
        ApiConfigState.endpointSelectionMode = provider
            ? normalizeEndpointMode(provider.endpointMode)
            : 'auto';
        ApiConfigState.endpointLatencies = {};
        syncSelectedEndpointOrigin(provider);
    }

    // `canManageModels` (settings-dialog.tsx:747) gates the 获取模型 button,
    // the model search toolbar and the custom-model panel on the same thing:
    // whether the supplier has a usable key. OpenTu reads it straight off the
    // draft; here the draft's `apiKey` only ever holds the server's *mask*
    // (the plaintext lives in `pendingKeys` until it is persisted), so a naive
    // read reports "no key" for a supplier the user just filled in.
    function providerHasKey(provider) {
        if (!provider) return false;
        const pending = (ApiConfigState.pendingKeys || {})[provider.id];
        if (String(pending || '').trim()) return true;
        // A deliberate clear wins over the mask: the draft may still carry
        // the server's censored form from the last load, but the user asked
        // for the key to be gone, so the panel must behave as if there is
        // none until the delete is persisted.
        if ((ApiConfigState.clearedKeys || {})[provider.id]) return false;
        // `provider.apiKey` holds the server's *mask*, never the plaintext – 
        // but a mask still proves a key is configured, which is exactly what
        // this flag answers.
        return !!(provider.hasKey || String(provider.apiKey || '').trim());
    }

    // `hasKey` is what the key-dependent copy keys off (badge counts, the
    // placeholder shown in the secret input, the hero's model count). Keep it
    // in sync whenever the user types or clears the field.
    function syncKeyState(provider, plaintext) {
        if (!provider) return;
        const value = String(plaintext == null ? '' : plaintext).trim();
        if (value) {
            ApiConfigState.pendingKeys[provider.id] = value;
            // Typing again retracts an earlier clear.
            delete (ApiConfigState.clearedKeys || {})[provider.id];
            provider.hasKey = true;
        } else {
            delete ApiConfigState.pendingKeys[provider.id];
            // The field is empty. Two readings are possible and only the
            // user knows which one they meant:
            //   – the input was never touched (it starts blank because the
            //     secret is write-only) ← keep the stored key;
            //   – the user selected the stored key and deleted it ← remove
            //     it.
            // `clearedKeys` records the second case. It is set when the
            // field *had* a value and the user emptied it, so a blank
            // untouched field never wipes a configured key.
            //
            // "Had a value" is judged from the server's own view of the key
            // (`savedKeyMask` / `hasKey`), not from the field: by the time
            // the `input` handler runs it has already dropped the cached
            // plaintext, so the field is already empty by then.
            const hadValue = !!(ApiConfigState.savedKeyMask || {})[provider.id]
                || !!(provider && provider.hasKey);
            if (hadValue) {
                ApiConfigState.clearedKeys[provider.id] = true;
            }
            // Either way the supplier has no usable key right now.
            provider.hasKey = false;
        }
    }

    // OpenTu getProviderAvatarTheme (settings-dialog.tsx:909-917) hashes
    // `id-providerType-name` as a weighted char-code sum and indexes the
    // 5-tone palette; mirror it so a given profile keeps its colour.
    function avatarTone(provider) {
        const seed = [provider.id, provider.providerType, provider.name]
            .map((part) => String(part == null ? '' : part))
            .join('-');
        let total = 0;
        Array.from(seed).forEach((char, index) => {
            total += char.charCodeAt(0) * (index + 1);
        });
        return AVATAR_TONES[total % AVATAR_TONES.length];
    }

    // OpenTu getProviderAvatarLabel (settings-dialog.tsx:895-907): prefer the
    // first ASCII alphanumeric run, else the first character; fall back to 例'
    function initialOf(name) {
        const text = String(name || '').trim();
        if (!text) return '例';
        const ascii = text.match(/[A-Za-z0-9]+/g);
        if (ascii && ascii[0]) return ascii[0].charAt(0).toUpperCase();
        return Array.from(text)[0].toUpperCase();
    }

    // ── Local cache ──────────────────────────────────────────────────

    function saveLocalCache() {
        try {
            const snapshot = {
                providers: ApiConfigState.providers.map((p) => ({
                    id: p.id,
                    name: p.name,
                    baseUrl: p.baseUrl,
                    apiFormat: p.apiFormat,
                    enabled: p.enabled,
                    models: p.models,
                    capabilities: p.capabilities,
                    apiKey: p.hasKey ? '***' : '',
                })),
                selectedProviderId: ApiConfigState.selectedProviderId,
                activeModel: ApiConfigState.activeModel,
                activePresetId: ApiConfigState.activePresetId,
            };
            localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(snapshot));
        } catch (err) { /* storage disabled – ignore */ }
    }

    // ── Data loading ──────────────────────────────────────────────────

    function loadConfig() {
        return apiFetch('/api/ai-config')
            .then((config) => {
                ApiConfigState.config = config || {};
                ApiConfigState.activeModel = config.model || (config.preferences || {}).imageModel || '';
                return apiFetch('/api/providers');
            })
            .then((data) => {
                ApiConfigState.providers = (data.providers || []).map((p) => Object.assign({}, p, {
                    models: normalizeChannelModels(p.models || []),
                    capabilities: Object.assign({}, DEFAULT_CAPABILITIES, p.capabilities || {}),
                    proxyMode: normalizeProxyMode(p.proxyMode),
                    // The OpenTu 「保留原图」 switch – a reference image
                    // travels uncompressed when it is on.
                    keepOriginalImage: !!p.keepOriginalImage,
                    // The 「自动选择」 position of the endpoint panel. It is
                    // stored WITH the channel, so a hand-picked endpoint
                    // survives a reopen of the window. OpenTu keeps it in
                    // React state and resets it on every profile change
                    // (settings-dialog.tsx:1741-1743) – so the choice was
                    // forgotten as soon as the dialog was closed.
                    endpointMode: normalizeEndpointMode(p.endpointMode),
                }));
                ApiConfigState.meta.providerTypes = data.providerTypes || ApiConfigState.meta.providerTypes;
                if (data.authTypes) ApiConfigState.meta.authTypes = data.authTypes;
                if (data.imageApiCompatibility) {
                    ApiConfigState.meta.imageApiCompatibility = data.imageApiCompatibility;
                }
                if (data.capabilities) ApiConfigState.meta.capabilities = data.capabilities;

                const decoded = decodeChannelModel(ApiConfigState.activeModel);
                if (!findProvider(ApiConfigState.selectedProviderId)) {
                    // The default channel is OpenTu's
                    // LEGACY_DEFAULT_PROVIDER_PROFILE_ID – the profile the
                    // 「默认。 tag belongs to and the one the dialog opens on
                    // (settings-dialog.tsx:810-826 initializes
                    // `selectedProfileId` with it).
                    //
                    // Magpie picked `providers[0]` instead, which is whatever
                    // the server listed first – a managed Tuzi group, or a
                    // supplier the user added last. So opening the window
                    // showed an arbitrary supplier instead of the default one.
                    if (findProvider(DEFAULT_PROVIDER_ID)) {
                        ApiConfigState.selectedProviderId = DEFAULT_PROVIDER_ID;
                    } else if (decoded && findProvider(decoded.channelId)) {
                        ApiConfigState.selectedProviderId = decoded.channelId;
                    } else {
                        ApiConfigState.selectedProviderId = ApiConfigState.providers[0]
                            ? ApiConfigState.providers[0].id : null;
                    }
                }
                // The endpoint selection mode belongs to the channel that is
                // now open – it is stored WITH it, so a hand-picked endpoint
                // survives a reopen of the window.
                const opened = selectedProvider();
                ApiConfigState.endpointSelectionMode = opened
                    ? normalizeEndpointMode(opened.endpointMode)
                    : 'auto';
                // The endpoint selection is ONE value for the whole dialog
                // (OpenTu `selectedEndpointUrl`), resolved against the
                // profile that is now open – so it has to wait until the
                // selection above is settled.
                syncSelectedEndpointOrigin(selectedProvider());
                ApiConfigState.loaded = true;
                ApiConfigState.savedKeyMask = {};
                // A fresh server response is the new truth: any unsaved
                // plaintext belongs to a draft the server has now replaced.
                ApiConfigState.pendingKeys = {};
                // Same for cached secrets – they may have been rotated upstream.
                ApiConfigState.loadedKeys = {};
                // A pending delete is spent once it has been persisted; a
                // reload that still shows the key means the delete never
                // reached the server, so the intent is dropped rather than
                // silently replayed against a key the user may have re-typed.
                ApiConfigState.clearedKeys = {};
                ApiConfigState.providers.forEach((p) => {
                    // Remember the masked secret the server handed us. The
                    // write-only key input can only compare against this:
                    // `provider.apiKey` holds the mask, so comparing the draft
                    // against itself would always look unchanged.
                    ApiConfigState.savedKeyMask[p.id] = p.apiKey || '';
                });
                saveLocalCache();
                // Rehydrate prices from the previous session BEFORE the first
                // paint, so the input bar shows them immediately on reload
                // instead of staying blank until a manual fetch.
                restorePricingCache();
                render();
                notifyConfigChanged();
                // Then quietly revalidate in the background if the cache went
                // stale (OpenTu warmupProviderCaches, service.ts:926-956).
                warmupPricingCaches();
                return ApiConfigState;
            });
    }

    function refreshConfig() {
        return loadConfig().catch((err) => {
            showConfigToast('加载配置失败：'  + err.message, 'error');
        });
    }

    function notifyConfigChanged() {
        document.dispatchEvent(new CustomEvent('magpie:config-changed'));
    }

    // ── Persistence ───────────────────────────────────────────────────

    function saveProvider(provider, options) {
        const keepSelection = !!(options && options.keepSelection);
        // A freshly added provider only exists client-side. `findProvider` would
        // already match its draft (it is pushed into the list), so we must not
        // derive the verb from that – otherwise we would PUT to an id the
        // server has never seen and get a 404.
        const existing = options && options.create
            ? null
            : findProvider(provider.id);
        const payload = Object.assign({}, provider);
        // The API key is write-only: the input is prefilled with nothing
        // (or with the plaintext we already hold), while the draft carries
        // the server's *masked* key. Three cases have to be told apart:
        //
        //   – the user typed a new key ← send it;
        //   – the user never touched the field ← send nothing, so the
        //     stored secret survives;
        //   – the user emptied a field that held a key ← send an explicit
        //     empty string, which REMOVES the secret.
        //
        // Sending the mask back would overwrite the real secret with its
        // own censored form, so the mask is never echoed. The clear intent
        // is recorded by `syncKeyState` in `clearedKeys`.
        const typed = String((ApiConfigState.pendingKeys || {})[provider.id] || '').trim();
        const knownMask = (ApiConfigState.savedKeyMask || {})[provider.id] || '';
        const cleared = !!(ApiConfigState.clearedKeys || {})[provider.id];
        delete payload.apiKey;
        if (cleared) {
            payload.apiKey = '';
        } else if (typed && typed !== knownMask) {
            payload.apiKey = typed;
        }
        const method = existing ? 'PUT' : 'POST';
        const url = existing ? '/api/providers/' + encodeURIComponent(provider.id) : '/api/providers';
        return apiFetch(url, {
            method: method,
            body: JSON.stringify(payload),
        }).then((res) => {
            const saved = res.provider;
            const index = ApiConfigState.providers.findIndex((p) => p.id === saved.id);
            const normalized = Object.assign({}, saved, {
                models: normalizeChannelModels(saved.models || []),
                capabilities: Object.assign({}, DEFAULT_CAPABILITIES, saved.capabilities || {}),
                proxyMode: normalizeProxyMode(saved.proxyMode),
                keepOriginalImage: !!saved.keepOriginalImage,
                endpointMode: normalizeEndpointMode(saved.endpointMode),
            });
            if (index >= 0) {
                // Update the EXISTING object in place instead of swapping in a
                // new one. The detail panel's handlers close over the draft
                // object they were bound with (`bindProviderDetail(provider,
                // host)`), so replacing it left those handlers writing into an
                // orphan: the field the user edited was persisted from that
                // stale copy and never reached the row the panel was actually
                // showing.
                //
                // Mutating in place keeps every live reference pointing at the
                // current state of that supplier.
                const current = ApiConfigState.providers[index];
                Object.keys(current).forEach((key) => { delete current[key]; });
                Object.assign(current, normalized);
            } else {
                ApiConfigState.providers.push(normalized);
            }
            if (normalized.id === ApiConfigState.selectedProviderId) {
                syncSelectedEndpointOrigin(normalized);
            }
            if (!keepSelection) ApiConfigState.selectedProviderId = normalized.id;
            ApiConfigState.savedKeyMask[normalized.id] = normalized.apiKey || '';
            // The clear intent has been carried out – the server now holds
            // whatever the user asked for, so the marker must not survive
            // into the next edit (or it would wipe a key the user types
            // later without ever touching the field).
            delete (ApiConfigState.clearedKeys || {})[normalized.id];
            // The secret is on the server now; drop the plaintext copy so it
            // stops being echoed around the client. An empty response mask
            // means the save failed to store it – keep the draft so the next
            // persist retries instead of silently losing the key.
            if (normalized.hasKey) {
                // Read before deleting: the plaintext we just persisted becomes
                // the cached copy, so a later re-render refills the field
                // without another round trip.
                const savedPlain = String((ApiConfigState.pendingKeys || {})[normalized.id] || '').trim();
                delete (ApiConfigState.pendingKeys || {})[normalized.id];
                if (savedPlain) ApiConfigState.loadedKeys[normalized.id] = savedPlain;
            } else {
                // The key was removed – the cached plaintext is stale and must
                // not be used to refill the field on the next render.
                delete (ApiConfigState.pendingKeys || {})[normalized.id];
                delete (ApiConfigState.loadedKeys || {})[normalized.id];
            }
            // `dirty` tracks the row currently open in the detail panel. Saving a
            // *different* row (e.g. toggling enable in the sidebar) must not
            // clear the selected row's unsaved marker.
            if (!keepSelection || provider.id === ApiConfigState.selectedProviderId) {
                ApiConfigState.dirty = false;
            }
            saveLocalCache();
            notifyConfigChanged();
            return normalized;
        });
    }

    // ── Field-level autosave plumbing ─────────────────────────────────
    // Autosave must NOT call render(): saveProvider swaps the draft object for
    // the server-normalized copy, and a full re-render would blow away the
    // focused input (losing caret position and any half-typed text) on every
    // keystroke-triggered save. So we persist and only touch the hero's
    // 已保存'未保存 chip.
    let persistTimer = null;
    let persistInFlight = false;
    let persistInFlightPromise = null;
    let persistQueued = false;

    function paintSaveState() {
        const chip = el('sdSaveStateChip');
        if (chip) chip.textContent = ApiConfigState.dirty ? '未保存'  : '已保存' ;
    }

    function schedulePersist() {
        ApiConfigState.dirty = true;
        paintSaveState();
        if (persistTimer) clearTimeout(persistTimer);
        persistTimer = setTimeout(() => {
            persistTimer = null;
            persistNow();
        }, 600);
    }

    function persistNow(targetProvider) {
        // Autosave must target an explicit provider: toggling the enable
        // switch in the sidebar can belong to a *non-selected* row.
        const provider = targetProvider || selectedProvider();
        if (!provider) return Promise.resolve();
        if (persistInFlight) {
            // Coalesce: remember that more edits arrived and re-run once.
            persistQueued = true;
            return persistInFlightPromise || Promise.resolve();
        }
        persistInFlight = true;
        persistInFlightPromise = saveProvider(provider, { keepSelection: true })
            .then((saved) => {
                showConfigToast('已自动保存' , 'ok');
                // Hand the server-normalized copy back to callers that must
                // act on freshly persisted state (e.g. 获取模型, which the
                // server reads the key from).
                return saved;
            })
            .catch((err) => {
                ApiConfigState.dirty = true;
                showConfigToast('保存失败：'  + err.message, 'error');
            })
            .finally(() => {
                persistInFlight = false;
                persistInFlightPromise = null;
                paintSaveState();
                if (persistQueued) {
                    persistQueued = false;
                    schedulePersist();
                }
            });
        return persistInFlightPromise;
    }

    function deleteProvider(providerId) {
        // The supplier is dropped from the local list **right away** — the
        // intent is the user's, and the row must not stay on the screen
        // while the server is still thinking. If the server refuses, the
        // row is put back.
        const index = ApiConfigState.providers.findIndex((p) => p.id === providerId);
        const removed = index >= 0 ? ApiConfigState.providers[index] : null;
        const previousSelection = ApiConfigState.selectedProviderId;
        const removeLocal = () => {
            ApiConfigState.providers = ApiConfigState.providers.filter((p) => p.id !== providerId);
            if (ApiConfigState.selectedProviderId === providerId) {
                // Fall back to the DEFAULT supplier, not to whatever the list
                // happens to start with – the same rule the window opens with
                // (see `loadConfig`).
                const fallback = findProvider(DEFAULT_PROVIDER_ID)
                    || ApiConfigState.providers[0];
                ApiConfigState.selectedProviderId = fallback ? fallback.id : null;
            }
            delete (ApiConfigState.autoPricingUrls || {})[providerId];
            saveLocalCache();
            notifyConfigChanged();
        };
        const restoreLocal = () => {
            if (!removed) return;
            // The row goes back where it was, so the order of the list does
            // not change under the user.
            const list = ApiConfigState.providers.slice();
            list.splice(Math.min(index, list.length), 0, removed);
            ApiConfigState.providers = list;
            ApiConfigState.selectedProviderId = previousSelection;
            delete (ApiConfigState.autoPricingUrls || {})[providerId];
            saveLocalCache();
            notifyConfigChanged();
        };
        removeLocal();
        return apiFetch('/api/providers/' + encodeURIComponent(providerId), { method: 'DELETE' })
            .then(() => {
                // The row is already gone — nothing more to do.
            })
            .catch((err) => {
                // "Provider not found" means the server never had this
                // supplier – it only ever existed as a local draft. There is
                // nothing left to delete there, so removing it locally IS the
                // successful outcome. Reporting a failure here was the bug:
                // the row vanished on the next reload, which looked like a
                // delete that "worked but reported an error".
                if (err && err.status === 404) {
                    removeLocal();
                    return;
                }
                // The delete did not happen — the row goes back and the
                // user is told why.
                restoreLocal();
                showConfigToast('删除供应商失败：' + (err.message || '未知错误'), 'error');
                throw err;
            });
    }

    function saveAiConfig(extra) {
        const config = Object.assign({}, ApiConfigState.config, extra || {});
        if (ApiConfigState.activeModel) config.model = ApiConfigState.activeModel;
        return apiFetch('/api/ai-config', {
            method: 'POST',
            body: JSON.stringify({ config: config }),
        }).then((res) => {
            ApiConfigState.config = res.config || config;
            ApiConfigState.dirty = false;
            saveLocalCache();
            notifyConfigChanged();
            return res.config;
        });
    }

    // ── UI: WinBox window ──────────────────────────────────────────────
    //
    // OpenTu settings-dialog.tsx:4883-4911 renders the whole settings surface
    // inside a WinBox window: 88% × 88%, min 1080 × 680, centred, maximizable,
    // not minimizable, movable + resizable, no modal backdrop. The React
    // version portals children into `.winbox-content-wrapper` inside `.wb-body`;
    // we build that wrapper by hand because there is no React runtime here.

    const WINBOX_SETTINGS_CLASSES = [
        'winbox-react',
        'winbox-ai-generation',
        'winbox-tool-window',
        'winbox-settings-window',
        'no-min',
        // OpenTu disables full-screen on every window (WinBoxWindow.tsx:606).
        'no-full',
    ];

    ApiConfigState.winbox = null;

    function isCompactViewport() {
        return !!(window.matchMedia && window.matchMedia('(max-width: 980px)').matches);
    }

    // OpenTu measures the dialog element with a ResizeObserver and derives
    // `isSinglePanel` from its width (settings-dialog.tsx:743-744):
    //
    //   isSinglePanel = isCompactLayout && (dialogWidth ? dialogWidth < 600
    //                                                   : viewportWidth < 600)
    //
    // Below 600px the catalogue and the detail can no longer sit side by
    // side, so the view becomes a two-stage flow (catalogue ← detail ← 
    // back). Between 600px and the 980px breakpoint both columns stay
    // visible, only the chrome gets more compact.
    function dialogWidth() {
        const dialog = document.querySelector('.sd-dialog');
        if (!dialog) return 0;
        const width = dialog.getBoundingClientRect().width;
        return width || 0;
    }

    function isSinglePanel() {
        if (!isCompactViewport()) return false;
        const width = dialogWidth();
        return width > 0 ? width < 600 : window.innerWidth < 600;
    }

    function settingsWindowOptions(compact) {
        return {
            id: 'magpie-settings-window',
            title: '设置',
            width: compact ? '100%' : '88%',
            height: compact ? '100%' : '88%',
            minwidth: compact
                ? Math.max(320, Math.min(window.innerWidth - 16, 640))
                : 1080,
            minheight: compact
                ? Math.max(520, Math.min(window.innerHeight - 16, 820))
                : 680,
            x: 'center',
            y: 'center',
            // `max` is the "start maximized" flag in WinBox – the button is
            // always rendered in the header, so the window should open at
            // 88% × 88% like OpenTu does.
            max: false,
            min: false,
            autosize: false,
            overflow: true,
            modal: false,
            background: '#ffffff',
            class: WINBOX_SETTINGS_CLASSES.slice(),
        };
    }

    // The template is moved into the WinBox body, and the window is destroyed
    // on close – so keep a live reference to re-mount it on the next open.
    let settingsTemplate = null;

    // Move the body template (declared once in gallery.html) into the window.
    function mountWindowBody(wb) {
        const template = settingsTemplate || el('sdWindowTemplate');
        if (!template || !wb || !wb.body) return null;
        settingsTemplate = template;
        // The template ships hidden in gallery.html so it does not flash before
        // the window exists. Once mounted into the window body it must become
        // visible again, otherwise the window renders as an empty white panel.
        template.hidden = false;
        template.removeAttribute('hidden');
        const wrapper = document.createElement('div');
        wrapper.className = 'winbox-content-wrapper';
        wrapper.appendChild(template);
        wb.body.textContent = '';
        wb.body.appendChild(wrapper);
        return wrapper;
    }

    // OpenTu hides the full-screen control on every window
    // (WinBoxWindow.tsx:606 `classList.push('no-full')`) – full-screen breaks
    // the layout because the window body relies on measured heights. Without
    // this class Magpie renders an extra 4th button that the reference doesn't
    // have, so the header shows maximize / fullscreen / close instead of the
    // reference's split / maximize / close.
    const WINBOX_SPLIT_ICON =
        'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPjxyZWN0IHg9IjMiIHk9IjMiIHdpZHRoPSIxOCIgaGVpZ2h0PSIxOCIgcng9IjIiIHJ5PSIyIj48L3JlY3Q+PGxpbmUgeDE9IjEyIiB5MT0iMyIgeDI9IjEyIiB5Mj0iMjEiPjwvbGluZT48L3N2Zz4=';

    // Split the window to the right (or left when the right half is taken).
    // Mirrors WinBoxWindow.handleSplit (WinBoxWindow.tsx:422-517).
    function handleWindowSplit() {
        const wb = ApiConfigState.winbox;
        if (!wb || !wb.window) return;

        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;
        const halfWidth = Math.floor(viewportWidth / 2);

        const occupied = { left: false, right: false };
        if (typeof window.WinBox !== 'undefined' && window.WinBox.stack) {
            window.WinBox.stack().forEach((other) => {
                if (other === wb) return;
                if (Math.abs(other.width - viewportWidth / 2) < 20) {
                    if (other.x < 20) occupied.left = true;
                    if (Math.abs(other.x + other.width - viewportWidth) < 20) occupied.right = true;
                }
            });
        }

        const doSplit = (side) => {
            // WinBox's minwidth would refuse the half-width resize, so relax it
            // first and remember the original to restore on re-centre.
            if (wb._magpieMinwidth == null) wb._magpieMinwidth = wb.minwidth;
            wb.minwidth = Math.min(200, halfWidth);
            wb.left = 0;
            wb.right = 0;
            wb.top = 0;
            wb.bottom = 0;
            wb.resize(halfWidth, viewportHeight).move(
                side === 'left' ? 0 : viewportWidth - halfWidth,
                0
            );
            wb._magpieSplitSide = side;
        };

        const doRestoreCenter = () => {
            const width = Math.floor(viewportWidth * 0.88);
            const height = Math.floor(viewportHeight * 0.88);
            if (wb._magpieMinwidth != null) {
                wb.minwidth = wb._magpieMinwidth;
                wb._magpieMinwidth = null;
            }
            wb.left = 0;
            wb.right = 0;
            wb.top = 0;
            wb.bottom = 0;
            wb._magpieSplitSide = null;
            wb.resize(width, height).move(
                Math.floor((viewportWidth - width) / 2),
                Math.floor((viewportHeight - height) / 2)
            );
        };

        // Cycle: centred -> right half -> left half -> centred. A half is
        // skipped when another window already occupies it.
        const current = wb._magpieSplitSide;
        if (current === 'left' || (current === 'right' && occupied.left)) {
            doRestoreCenter();
        } else if (current === 'right') {
            doSplit('left');
        } else if (occupied.right && !occupied.left) {
            doSplit('left');
        } else {
            doSplit('right');
        }
    }

    function createSettingsWindow() {
        if (typeof window.WinBox !== 'function') return null;
        const wb = new window.WinBox(settingsWindowOptions(isCompactViewport()));
        ApiConfigState.winbox = wb;
        mountWindowBody(wb);
        // OpenTu's first header control is the split toggle
        // (WinBoxWindow.tsx:825-833). WinBox inserts custom controls at
        // childNodes[index], so index 0 places it left of the built-in ones.
        wb.addControl({
            index: 0,
            class: 'wb-split',
            image: WINBOX_SPLIT_ICON,
            click: (event) => {
                event.preventDefault();
                event.stopPropagation();
                handleWindowSplit();
            },
        });
        // WinBox binds onclose once at construction; keep ours as the live one.
        wb.onclose = handleSettingsWindowClose;
        return wb;
    }

    function ensureSettingsWindow() {
        let wb = ApiConfigState.winbox;
        if (wb && wb.window && wb.window.isConnected) {
            if (wb.hidden) wb.show();
            return wb;
        }
        wb = createSettingsWindow();
        if (wb) render();
        return wb;
    }

    function openApiConfigModal(options) {
        const opts = options || {};
        if (opts.view) ApiConfigState.view = opts.view;
        if (opts.providerId) ApiConfigState.selectedProviderId = opts.providerId;
        if (!ensureSettingsWindow()) {
            showConfigToast('窗口组件未加载' , 'error');
            return;
        }
        render();
        // OpenTu settings-dialog.tsx:1667-1697 kicks off the site fetch the
        // moment the settings surface opens, so the endpoint panel is already
        // populated on the first paint. Nothing did that here, which is why
        // the list stayed empty until 测选 filled it in as a side effect.
        ensureEndpointsLoaded();
        // The measured proxy status, for the same reason: the channel
        // detail has to show WHICH route is in use, and that answer comes
        // from the server.
        refreshProxyStatus();
        if (!ApiConfigState.loaded) refreshConfig();
        if (ApiConfigState.view === 'pixso') refreshPixsoStatus();
        document.addEventListener('keydown', apiConfigKeyHandler);
    }

    // The measured proxy status of every channel. Fetched when the
    // settings surface opens and refreshed after a re-probe.
    //
    // A failure here is NOT fatal – the status line is informational, so a
    // missing measurement must never keep the settings panel from opening.
    function refreshProxyStatus() {
        return apiFetch('/api/proxy-settings')
            .then((data) => {
                ApiConfigState.proxyStatus = data || {};
                const main = el('sdMain');
                if (main) render();
            })
            .catch(() => { /* informational only – never block */ });
    }

    function discoveryOpen() {
        const modal = el('sdDiscoveryModal');
        return !!(modal && !modal.classList.contains('hidden'));
    }

    // OpenTu handleWindowClose ← handleCancel: closing the window persists the
    // draft instead of discarding it. Returning false lets WinBox close.
    function handleSettingsWindowClose() {
        document.removeEventListener('keydown', apiConfigKeyHandler);
        if (discoveryOpen()) return false;
        if (ApiConfigState.dirty) persistDraftsOnClose();
        return false;
    }

    function persistDraftsOnClose() {
        if (!ApiConfigState.dirty || !ApiConfigState.loaded) return;
        const provider = selectedProvider();
        if (!provider) {
            ApiConfigState.dirty = false;
            return;
        }
        saveProvider(provider)
            .then(() => { ApiConfigState.dirty = false; })
            .catch((err) => showConfigToast('设置尚未保存，请检查后重试，'  + err.message, 'error'));
    }

    function closeApiConfigModal() {
        closeRouteModelPanel();
        const wb = ApiConfigState.winbox;
        if (wb && wb.window && wb.window.isConnected) wb.close();
        else document.removeEventListener('keydown', apiConfigKeyHandler);
    }

    function apiConfigKeyHandler(event) {
        if (event.key === 'Escape') {
            if (discoveryOpen()) {
                if (window.MagpieApiConfigDiscovery) {
                    window.MagpieApiConfigDiscovery.close();
                }
                return;
            }
            // The model board closes on Escape before the dialog does.
            if (routeModelPanelEl) {
                closeRouteModelPanel();
                return;
            }
            closeApiConfigModal();
        }
    }

    function showConfigToast(message, kind) {
        const toast = el('sdToast');
        if (!toast) {
            if (typeof showToast === 'function') showToast(message);
            return;
        }
        toast.textContent = message;
        toast.className = 'sd-toast' + (kind ? ' sd-toast--' + kind : '') + ' show';
        clearTimeout(showConfigToast._timer);
        showConfigToast._timer = setTimeout(() => {
            toast.classList.remove('show');
        }, 4000);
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
     * Ask the user for a line of text.
     *
     * Same story as ``askConfirm`` — the native ``window.prompt`` returns
     * an empty string here, which silently cancels the whole action.
     *
     * @param {string} message
     * @param {string} [value]  The initial value.
     * @param {string} [placeholder]
     * @returns {Promise<string|null>}
     */
    function askText(message, value, placeholder) {
        const dialog = window.MagpieDialog;
        if (!dialog || typeof dialog.ask !== 'function') {
            return Promise.resolve(null);
        }
        return dialog.ask(message, value, placeholder);
    }

    // ── Rendering ─────────────────────────────────────────────────────

    function render() {
        renderNav();
        const main = el('sdMain');
        if (!main) return;

        // View-scoped panel modifiers must be cleared on every render – 
        // `classList.add` below is cumulative, so leaving a stale
        // `--providers` on the panel would keep the next view wearing the
        // previous one's padding and section rules.
        main.classList.remove(
            'sd-content-panel--providers',
            'sd-content-panel--compact',
            'sd-content-panel--detail'
        );

        const workspace = document.querySelector('.sd-workspace');
        const sidebar = document.querySelector('.sd-sidebar');
        // OpenTu shows the provider catalogue only for the views that have one.
        const single = ApiConfigState.view === 'tuzi-account' || ApiConfigState.view === 'pixso';

        // OpenTu renderActiveView (settings-dialog.tsx:3082-3129): below the
        // single-panel threshold the catalogue and the detail are two
        // separate stages rendered into the content panel, with the sidebar
        // column removed entirely.
        const singlePanel = isSinglePanel();
        const catalogStage = singlePanel &&
            (ApiConfigState.view === 'providers' || ApiConfigState.view === 'presets') &&
            (ApiConfigState.view === 'providers'
                ? ApiConfigState.compactProviderMode === 'catalog'
                : ApiConfigState.compactPresetMode === 'catalog');

        if (workspace) {
            workspace.classList.toggle('sd-workspace--single', single || singlePanel);
            // OpenTu keeps the catalogue column visible in the compact range
            // that is still wide enough for two columns
            // (settings-dialog.tsx:3100-3103 / 3121-3123), and marks the
            // workspace with `--show-sidebar` so the grid stays two-column
            // even though the compact media query collapsed it.
            workspace.classList.toggle('sd-workspace--show-sidebar',
                !single && !singlePanel && isCompactViewport() &&
                (ApiConfigState.view === 'providers' || ApiConfigState.view === 'presets'));
        }
        if (sidebar) sidebar.hidden = single || singlePanel;

        // The sidebar hosts the provider catalogue or the preset catalogue
        // depending on the active view. OpenTu has no sidebar header in the
        // provider view – the 新增供应商 action lives in the 供应商目录 summary
        // row (compact) or the closing `sidebar-add` row (desktop), both keyed
        // off `[data-sd-add-provider]`, so nothing needs resetting here.

        if (ApiConfigState.view === 'tuzi-account') {
            renderTuziAccountView(main);
        } else if (ApiConfigState.view === 'pixso') {
            renderPixsoBridgeView(main);
        } else if (ApiConfigState.view === 'providers') {
            // The catalogue can hide a provider that is still the active one
            // (a `tuzi-managed-*` row is filtered out outside Tuzi mode, and the
            // saved active model can point at one). Rendering that row's detail
            // would show a profile with no selectable entry in the sidebar, so
            // fall back to the first visible row first – OpenTu's selected id
            // can only ever come from the filtered list (tsx:3057-3098).
            const groups = providerGroups();
            const visible = groups.reduce((acc, group) => acc.concat(group.items), []);
            if (visible.length && !visible.some((p) => p.id === ApiConfigState.selectedProviderId)) {
                selectProvider(visible[0].id);
            }
            if (catalogStage) {
                renderProviderCatalogStage(main);
            } else {
                renderProviderSidebar();
                renderProviderDetail(main, singlePanel);
            }
        } else if (ApiConfigState.view === 'presets') {
            if (catalogStage) {
                renderPresetCatalogStage(main);
            } else {
                renderPresetsView(main, singlePanel);
            }
        }
    }

    // OpenTu renderCompactCatalog (settings-dialog.tsx:2028-2036) – the
    // catalogue stage of a single-panel layout, wrapped in the stage-enter
    // animation.
    function renderProviderCatalogStage(host) {
        const groups = providerGroups();
        const summary =
            '<div class="sd-sidebar-summary sd-sidebar-summary--catalog">' +
            '<div class="sd-sidebar-summary-row">' +
            '<span class="sd-sidebar-summary-title">供应商目录</span>' +
            '<button type="button" class="sd-sidebar-summary-action" data-sd-add-provider>新增供应商</button>' +
            '</div>' +
            '<span class="sd-sidebar-summary-text">先从列表里选择供应商，再进入对应的配置页面。</span>' +
            '</div>';

        host.classList.add('sd-content-panel--compact');
        host.innerHTML =
            '<div class="sd-mobile-stage">' +
            providerCatalogueHtml(groups, summary) +
            '</div>';

        bindCatalogueStage(host, '[data-sd-provider]', '[data-sd-add-provider]', function (providerId) {
            selectProvider(providerId);
            ApiConfigState.compactProviderMode = 'detail';
        });
    }

    // The preset catalogue stage of a single-panel layout.
    function renderPresetCatalogStage(host) {
        const presets = ApiConfigState.presets || [];
        host.classList.add('sd-content-panel--compact');
        host.innerHTML =
            '<div class="sd-mobile-stage">' +
            presetCatalogueHtml(presets) +
            '</div>';

        bindCatalogueStage(host, '[data-sd-preset-select]', '[data-sd-create-preset]', function (presetId) {
            ApiConfigState.selectedPresetId = presetId;
            ApiConfigState.compactPresetMode = 'detail';
        });
    }

    // Wire the catalogue rows and the 新增 action of a catalogue stage.
    function bindCatalogueStage(host, rowSelector, addSelector, onSelect) {
        host.querySelectorAll(rowSelector).forEach((row) => {
            row.addEventListener('click', (event) => {
                if (event.target.closest('[data-sd-provider-toggle]')) return;
                const id = row.dataset.sdProvider || row.dataset.sdPresetSelect;
                if (!id) return;
                onSelect(id);
                render();
            });
        });
        // The enable/disable switch lives in the same row markup in the
        // single-panel layout, but the switch's OWN handler was only bound in
        // the three-column sidebar (`renderProviderSidebar`). In the compact
        // layout the button was painted and then did nothing – clicking
        // 「停用」 left the supplier enabled, and the model picker kept offering
        // its models. Bind it here so both layouts share one behavior.
        host.querySelectorAll('[data-sd-provider-toggle]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                toggleProviderEnabled(btn.dataset.sdProviderToggle);
            });
        });
        host.querySelectorAll(addSelector).forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.dataset.sdAddProvider !== undefined) {
                    addProvider();
                } else {
                    showPresetNamePrompt();
                }
            });
        });
    }

    // Enable / disable a supplier. Shared by the three-column sidebar and the
    // compact single-panel catalogue, so the switch behaves the same in both.
    //
    // OpenTu `handleProviderEnabledChange` (settings-dialog.tsx:1960-1993)
    // writes `enabled` into the profile draft and leaves the persistence to
    // the dialog's own save path. Here the write is immediate: the draft is
    // mutated, persisted, and the model list is refreshed – a stopped
    // supplier must disappear from the picker right away
    // (`allSelectableModels` skips it), otherwise the stop looks like it did
    // nothing.
    function toggleProviderEnabled(providerId) {
        const provider = findProvider(providerId);
        if (!provider) return;
        // OpenTu disables the switch for the legacy default profile
        // (settings-dialog.tsx:1913-1915): it is the library's floor.
        if (provider.id === DEFAULT_PROVIDER_ID) return;
        provider.enabled = provider.enabled === false;
        // The persisted copy is the truth for every other consumer (the model
        // picker reads the live state, the queue reads the server), so the
        // change has to reach the server before the UI claims it happened.
        if (provider.id === ApiConfigState.selectedProviderId) {
            schedulePersist();
        } else {
            persistNow(provider);
        }
        // Repaint the list so the switch reads 启用/停用 right away, and tell
        // the input bar to rebuild its model list (the stopped supplier's
        // models have to disappear from the picker).
        renderProviderSidebar();
        notifyConfigChanged();
    }

    function renderNav() {
        const nav = el('sdNav');
        if (!nav) return;
        const sections = settingsSections();
        // OpenTu seeds `activeView` to 'providers' outside Tuzi mode
        // (settings-dialog.tsx:1184-1186), so a persisted 'tuzi-account'
        // from a framed session can never strand the nav with nothing active.
        if (!sections.some((item) => item.key === ApiConfigState.view)) {
            ApiConfigState.view = 'providers';
        }
        nav.innerHTML = sections.map((item) =>
            '<button class="sd-nav-item' + (ApiConfigState.view === item.key ? ' sd-nav-item--active' : '') +
            '" data-sd-view="' + item.key + '">' +
            '<span class="sd-nav-item-title">' + esc(item.label) + '</span>' +
            '</button>'
        ).join('');
        nav.querySelectorAll('[data-sd-view]').forEach((btn) => {
            btn.addEventListener('click', () => {
                ApiConfigState.view = btn.dataset.sdView;
                // OpenTu handleViewChange (settings-dialog.tsx:787-808) resets
                // the single-panel stage to the catalogue when the user
                // switches views, so the new view never opens on a detail
                // stage belonging to the previous one.
                if (isCompactViewport()) {
                    ApiConfigState.compactProviderMode = 'catalog';
                    ApiConfigState.compactPresetMode = 'catalog';
                }
                render();
                if (btn.dataset.sdView === 'presets') loadPresets();
                if (btn.dataset.sdView === 'pixso') refreshPixsoStatus();
            });
        });
    }

    // ── Provider catalogue (sidebar) ──────────────────────────────────

    // OpenTu renderProviderList (settings-dialog.tsx:3057-3098) splits the
    // catalogue with two filters, and `showTuziProviders` gates both of them:
    //
    //   accountProfiles = showTuziProviders ? filter(isTuziManaged–  : []
    //   customProfiles  = filter(shouldShow– && !isTuziManaged– 
    //
    // `shouldShowProviderProfile` (provider-toggle-utils.ts:29-31) returns
    // `showTuziProviders || !id.startsWith('tuzi-managed-')`, and
    // `isTuziManagedProviderProfileId` is exactly that same prefix test
    // (settings-dialog.tsx:196-198). So when Tuzi mode is off – which is every
    // standalone install – the managed profiles are dropped from BOTH lists:
    // no account group is rendered at all and they never reach 自定义供应商.
    function isTuziManagedProviderProfileId(providerId) {
        return String(providerId || '').startsWith('tuzi-managed-');
    }

    // shouldShowProviderProfile (provider-toggle-utils.ts:29-31):
    //   return showTuziProviders || !profileId.startsWith('tuzi-managed-');
    function shouldShowProviderProfile(providerId, showTuziProviders) {
        return showTuziProviders || !String(providerId || '').startsWith('tuzi-managed-');
    }

    function providerGroups() {
        const showTuziProviders = isTuziEmbeddedMode();

        const accountProfiles = showTuziProviders
            ? ApiConfigState.providers.filter((p) => isTuziManagedProviderProfileId(p.id))
            : [];
        const customProfiles = ApiConfigState.providers.filter((p) =>
            shouldShowProviderProfile(p.id, showTuziProviders) &&
            !isTuziManagedProviderProfileId(p.id)
        );

        const groups = [];
        // The 自定义供应商 section is unconditional in the reference – it owns
        // the 新增供应商 pill even when it is empty.
        groups.push({ title: '自定义供应商', items: customProfiles });
        if (accountProfiles.length) {
            groups.push({ title: 'Tuzi 账户分组', items: accountProfiles, account: true });
        }
        return groups;
    }

    // OpenTu renderProviderRow (settings-dialog.tsx:2990-3052). The meta line
    // is compact-only (`isCompactLayout`), the 「默认。 tag marks the legacy
    // default profile, and the enable switch keeps its copy on mobile only.
    function providerRowHtml(provider) {
        const active = provider.id === ApiConfigState.selectedProviderId;
        const typeLabel = PROVIDER_TYPE_LABELS[provider.providerType] || provider.providerType || '';
        const compact = isCompactViewport();
        return '<div class="sd-provider-row' + (active ? ' sd-provider-row--active' : '') +
            (provider.enabled === false ? ' sd-provider-row--disabled' : '') +
            '" data-sd-provider="' + esc(provider.id) + '">' +
            '<button type="button" class="sd-provider-select" aria-pressed="' + (active ? 'true' : 'false') + '">' +
            '<span class="sd-provider-select-main">' +
            '<span class="sd-provider-avatar sd-provider-avatar--' + avatarTone(provider) + '" aria-hidden="true">' +
            '<span class="sd-provider-avatar-text">' + esc(initialOf(provider.name)) + '</span>' +
            '</span>' +
            '<span class="sd-provider-copy">' +
            '<span class="sd-provider-name-row">' +
            '<span class="sd-provider-name" title="' + esc(provider.name || '') + '">' +
            esc(provider.name || '未命名供应商') + '</span>' +
            (provider.id === DEFAULT_PROVIDER_ID ? '<span class="sd-provider-tag">默认</span>' : '') +
            '</span>' +
            // `.sd-provider-meta` is display:none unless the compact layout is
            // active, so the desktop row is name-only – same as OpenTu.
            (compact ? '<span class="sd-provider-meta">' +
                '<span>' + esc(typeLabel) + '</span>' +
                '<span>' + (provider.enabled !== false ? '启用' : '停用') + '</span>' +
                '</span>' : '') +
            '</span></span>' +
            (compact ? '<span class="sd-provider-arrow" aria-hidden="true">–</span>' : '') +
            '</button>' +
            '<div class="sd-provider-switch">' +
            '<span class="sd-provider-switch-copy">' +
            (provider.enabled !== false ? '启用' : '停用') + '</span>' +
            '<button class="sd-provider-toggle' + (provider.enabled !== false ? ' sd-provider-toggle--on' : '') +
            '" data-sd-provider-toggle="' + esc(provider.id) + '" ' +
            // OpenTu disables the switch for the legacy default profile
            // (settings-dialog.tsx:1913-1915).
            (provider.id === DEFAULT_PROVIDER_ID ? 'disabled ' : '') +
            'aria-label="启用供应商" title="启用 / 停用"></button>' +
            '</div>' +
            '</div>';
    }

    // OpenTu renderProviderList (settings-dialog.tsx:1827-1946). The 供应商目录 
        // summary row owns the 新增供应商 pill on compact; on desktop the same
        // action is the wide dashed `sidebar-add` row that closes the column.
        // The Tuzi account profiles stay in their own sub-section underneath,
        // sharing the same row renderer (Magpie-only grouping – the reference
        // filters them out unless `showTuziProviders` is set).
    function renderProviderSidebar() {
        const shell = el('sdSidebarShell');
        if (!shell) return;
        const groups = providerGroups();
        const compact = isCompactViewport();
        const catalogGroups = groups.filter((g) => !g.account);
        const accountGroups = groups.filter((g) => g.account);

        const summary =
            '<div class="sd-sidebar-summary sd-sidebar-summary--catalog">' +
            '<div class="sd-sidebar-summary-row">' +
            '<span class="sd-sidebar-summary-title">供应商目录</span>' +
            (compact
                ? '<button type="button" class="sd-sidebar-summary-action" data-sd-add-provider>新增供应商</button>'
                : '') +
            '</div>' +
            (compact
                ? '<span class="sd-sidebar-summary-text">先从列表里选择供应商，再进入对应的配置页面。</span>'
                : '') +
            '</div>';

        const groupSection = (group) =>
            '<section class="sd-provider-group sd-provider-group--' +
            (group.account ? 'account' : 'custom') + '">' +
            '<div class="sd-provider-group-heading"><span>' + esc(group.title) + '</span></div>' +
            '<div class="sd-provider-group-list">' +
            group.items.map(providerRowHtml).join('') +
            '</div></section>';

        shell.innerHTML = providerCatalogueHtml(groups, summary);

        shell.querySelectorAll('[data-sd-provider]').forEach((row) => {
            row.addEventListener('click', (event) => {
                if (event.target.closest('[data-sd-provider-toggle]')) return;
                selectProvider(row.dataset.sdProvider);
                // OpenTu handleSelectProfile (settings-dialog.tsx:810-826)
                // switches the single-panel view to the detail stage so the
                // user lands straight on the profile they tapped.
                if (isCompactViewport()) {
                    ApiConfigState.compactProviderMode = 'detail';
                }
                render();
            });
            row.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                openProviderContextMenu(event, row.dataset.sdProvider);
            });
        });
        shell.querySelectorAll('[data-sd-provider-toggle]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                // Shared with the compact single-panel catalogue – see
                // `toggleProviderEnabled`.
                toggleProviderEnabled(btn.dataset.sdProviderToggle);
            });
        });
        shell.querySelectorAll('[data-sd-add-provider]').forEach((btn) => {
            btn.addEventListener('click', () => { addProvider(); });
        });
    }

    // The catalogue markup, shared by the desktop sidebar column and the
    // single-panel catalogue stage. OpenTu renders the same `renderProviderList`
    // tree in both places (settings-dialog.tsx:1827-1946 vs 3112-3115).
    function providerCatalogueHtml(groups, summary) {
        const compact = isCompactViewport();
        const catalogGroups = groups.filter((g) => !g.account);
        const accountGroups = groups.filter((g) => g.account);
        return summary +
            '<div class="sd-sidebar-list sd-sidebar-list--catalog">' +
            catalogGroups.map((g) => g.items.map(providerRowHtml).join('')).join('') +
            '</div>' +
            (compact ? '' : '<button type="button" class="sd-sidebar-add" data-sd-add-provider>' +
                '<span class="sd-sidebar-add-icon">+</span><span>新增供应商</span></button>') +
            (accountGroups.length
                ? '<div class="sd-provider-groups sd-provider-groups--account">' +
                  accountGroups.map((group) => {
                      const groupSection =
                          '<section class="sd-provider-group sd-provider-group--account">' +
                          '<div class="sd-provider-group-heading"><span>' + esc(group.title) + '</span></div>' +
                          '<div class="sd-provider-group-list">' +
                          group.items.map(providerRowHtml).join('') +
                          '</div></section>';
                      return groupSection;
                  }).join('') + '</div>'
                : '');
    }

    // OpenTu handleCloneProfile (settings-dialog.tsx:1256-1284): deep-clone the
    // draft, mint a fresh id and suffix the name with 、 (副本)、 
    function cloneProvider(providerId) {
        const source = findProvider(providerId);
        if (!source) return;
        const cloned = JSON.parse(JSON.stringify(source));
        cloned.id = 'provider-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        cloned.name = (source.name || '供应商' ) + ' (副本)';
        cloned.hasKey = !!source.apiKey;
        ApiConfigState.providers.push(cloned);
        ApiConfigState.selectedProviderId = cloned.id;
        ApiConfigState.view = 'providers';
        ApiConfigState.dirty = true;
        render();
    }

    // OpenTu providerContextMenuItems (settings-dialog.tsx:1288-1313): 克隆 is
    // always offered; 删除 only for unmanaged profiles. The managed set is
    // OpenTu's `isManagedProviderProfile` (provider-toggle-utils.ts:19-24):
    // the built-in Tuzi profiles plus every `tuzi-managed-*` profile.
    function isManagedProvider(providerId) {
        const id = String(providerId || '');
        return TUZI_PROVIDER_PROFILE_IDS.indexOf(id) !== -1
            || isTuziManagedProviderProfileId(id);
    }

    let providerMenuEl = null;

    // The three-column model board of a preset route card (see
    // `openRouteModelPanel`). Only one is open at a time.
    let routeModelPanelEl = null;
    // The outside-click handler of the open board, removed on close so a
    // dismissed board does not keep a stale listener on the document.
    let routeModelPanelOutside = null;

    function closeProviderContextMenu() {
        if (providerMenuEl && providerMenuEl.parentNode) {
            providerMenuEl.parentNode.removeChild(providerMenuEl);
        }
        providerMenuEl = null;
        document.removeEventListener('mousedown', closeProviderContextMenu, true);
        document.removeEventListener('keydown', providerMenuKeyHandler, true);
        window.removeEventListener('resize', closeProviderContextMenu);
    }

    function providerMenuKeyHandler(event) {
        if (event.key === 'Escape') {
            event.stopPropagation();
            closeProviderContextMenu();
        }
    }

    function openProviderContextMenu(event, providerId) {
        closeProviderContextMenu();
        const items = [
            { key: 'clone', label: '克隆', icon: COPY_ICON, onSelect: () => cloneProvider(providerId) },
        ];
        if (!isManagedProvider(providerId)) {
            items.push({ key: 'divider' });
            items.push({
                key: 'delete',
                label: '删除',
                icon: TRASH_ICON,
                danger: true,
                onSelect: () => {
                    const provider = findProvider(providerId);
                    if (!provider) return;
                    askConfirm('确定删除供应商「' + (provider.name || '') + '」？', {
                        body: '该供应商的配置和密钥都会被移除，这一步不能撤销。',
                        okText: '删除',
                        cancelText: '取消',
                        danger: true,
                    }).then((ok) => {
                        if (!ok) return;
                        deleteProvider(providerId)
                            .then(() => {
                                showConfigToast('供应商已删除', 'ok');
                                render();
                            })
                            .catch((err) => showConfigToast('删除失败：' + err.message, 'error'));
                    });
                },
            });
        }

        const menu = document.createElement('div');
        menu.className = 'sd-context-menu';
        menu.setAttribute('role', 'menu');
        menu.innerHTML = items.map((item) => item.key === 'divider'
            ? '<div class="sd-context-menu-divider" role="separator"></div>'
            : '<button type="button" class="sd-context-menu-item' +
              (item.danger ? ' sd-context-menu-item--danger' : '') +
              '" role="menuitem" data-sd-menu-key="' + esc(item.key) + '">' +
              '<span class="sd-context-menu-icon">' + item.icon + '</span>' +
              '<span>' + esc(item.label) + '</span></button>'
        ).join('');

        menu.addEventListener('click', (menuEvent) => {
            const btn = menuEvent.target.closest('[data-sd-menu-key]');
            if (!btn) return;
            const item = items.find((entry) => entry.key === btn.dataset.sdMenuKey);
            closeProviderContextMenu();
            if (item && item.onSelect) item.onSelect();
        });

        document.body.appendChild(menu);
        providerMenuEl = menu;

        // Flip the menu when it would overflow the viewport edges.
        const rect = menu.getBoundingClientRect();
        const left = Math.max(8, Math.min(event.clientX, window.innerWidth - rect.width - 8));
        const top = Math.max(8, Math.min(event.clientY, window.innerHeight - rect.height - 8));
        menu.style.left = left + 'px';
        menu.style.top = top + 'px';

        document.addEventListener('mousedown', closeProviderContextMenu, true);
        document.addEventListener('keydown', providerMenuKeyHandler, true);
        window.addEventListener('resize', closeProviderContextMenu);
    }

    function addProvider() {
        // A new supplier starts blank, exactly like the reference's
        // createProviderProfileDraft (provider-profile-draft.ts:6-30):
        // no base URL, no key, no pricing URL, no endpoints. The API 地址
        // field is empty so the user types their own endpoint.
        //
        // Keeping the address empty also keeps the ENDPOINT panel hidden:
        // that panel is gated on the address resolving to a Tuzi host
        // (isTuziProviderProfile ← isTrustedTuziApiBaseUrl), so a blank
        // address means no panel – the same as a freshly added channel in
        // the reference.
        const draft = {
            id: 'provider-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
            name: '供应商 ' + (ApiConfigState.providers.length + 1),
            iconUrl: '',
            homepageUrl: '',
            providerType: 'openai-compatible',
            authType: 'bearer',
            apiFormat: 'openai',
            baseUrl: '',
            apiKey: '',
            hasKey: false,
            enabled: true,
            capabilities: Object.assign({}, DEFAULT_CAPABILITIES),
            extraHeaders: {},
            pricingUrl: '',
            cnyPerUsd: 0,
            pricingGroup: '',
            preferAsyncImageEndpoint: false,
            imageApiCompatibility: 'auto',
            providerGroup: '',
            proxyMode: 'system',
            models: [],
            catalog: { profileId: '', discoveredAt: null, discoveredModels: [], selectedModelIds: [] },
        };
        ApiConfigState.providers.push(draft);
        ApiConfigState.selectedProviderId = draft.id;
        ApiConfigState.view = 'providers';
        ApiConfigState.dirty = true;
        render();
        // Create it on the server right away. The draft used to live only in
        // the browser, which meant a DELETE on it answered "Provider not
        // found" and the supplier only vanished when the panel was reopened
        // and the list was re-fetched from the server. Persisting up front
        // makes the id real, so delete works immediately and autosave can
        // PUT to it afterwards.
        saveProvider(draft, { create: true })
            .then(() => {
                // `saveProvider` swaps the draft for the server-normalized
                // copy, which carries the id we asked for – keep the
                // selection pointing at it.
                if (ApiConfigState.selectedProviderId === draft.id) {
                    ApiConfigState.selectedProviderId = draft.id;
                }
                showConfigToast('供应商已创建', 'ok');
            })
            .catch((err) => {
                // The row could not be created – drop the orphan draft so the
                // list does not show a supplier that does not exist on the
                // server (and cannot be deleted).
                ApiConfigState.providers = ApiConfigState.providers.filter((p) => p.id !== draft.id);
                if (ApiConfigState.selectedProviderId === draft.id) {
                    ApiConfigState.selectedProviderId = ApiConfigState.providers[0]
                        ? ApiConfigState.providers[0].id : null;
                }
                showConfigToast('创建失败：'  + err.message, 'error');
                render();
            });
    }

    // ── Provider detail ───────────────────────────────────────────────

    function field(label, controlHtml, full) {
        return '<label class="sd-field' + (full ? ' sd-field--full' : '') + '">' +
            '<span class="sd-label">' + esc(label) + '</span>' + controlHtml + '</label>';
    }

    // A field whose control block holds more than one labelable element.
    //
    // `field()` wraps the control in a `<label>`, which is right for a single
    // input but invalid once the block also carries buttons – a `<label>` may
    // hold only ONE labelable descendant, and every click inside it is
    // forwarded to that control. The API 地址 field now nests the endpoint
    // panel (with its 测选 / 、 、 buttons) under its input, so it needs a
    // plain `<div>` with the caption as its own `<label>`.
    //
    // OpenTu uses exactly this shape (settings-dialog.tsx:3484-3488):
    //
    //   <div className="settings-dialog__field – -column – -full">
    //     <label className="settings-dialog__label – -stacked">API 地址</label>
    //     <input – />
    //     {isSelectedTuziProfile ? <div …endpoint-panel>–</div> : null}
    //   </div>
    function fieldColumn(label, controlHtml, full, controlId) {
        return '<div class="sd-field sd-field--column' + (full ? ' sd-field--full' : '') + '">' +
            '<label class="sd-label sd-label--stacked"' +
            (controlId ? ' for="' + esc(controlId) + '"' : '') + '>' + esc(label) + '</label>' +
            controlHtml + '</div>';
    }

    function selectHtml(id, values, current, labels) {
        const options = (values || []).map((value) => {
            const label = (labels && labels[value]) || value;
            return '<option value="' + esc(value) + '"' + (value === current ? ' selected' : '') + '>' +
                esc(label) + '</option>';
        }).join('');
        return '<select class="sd-select" id="' + id + '">' + options + '</select>';
    }

    // OpenTu settings-dialog.tsx:3710-3744 – write-only password input with an
    // eye / eye-off toggle icon (Eye 16px) that prevents focus loss on mousedown.
    function secretHtml(id, provider) {
        // The field is prefilled with the real key whenever we already have it:
        // either the user just typed it (`pendingKeys`) or the server handed it
        // back (`loadedKeys`). That way the box never sits empty-and-masked and
        // the user can always see at a glance that a key is configured.
        // `type="password"` keeps it rendered as dots until the eye is pressed.
        const typed = String((ApiConfigState.pendingKeys || {})[provider.id] || '').trim();
        const loaded = String((ApiConfigState.loadedKeys || {})[provider.id] || '').trim();
        const value = typed || loaded;
        const placeholder = provider.hasKey ? (provider.apiKey || '') : 'sk-–' ;
        return '<div class="sd-secret-input-wrap sd-secret-input-wrap--formatted">' +
            '<input class="sd-input sd-secret-input" id="' + id + '" type="password" value="' +
            esc(value) + '" placeholder="' +
            esc(placeholder) + '" autocomplete="off" spellcheck="false" autocapitalize="off" ' +
            'autocorrect="off" data-1p-ignore>' +
            '<button type="button" class="sd-secret-toggle" data-sd-secret-toggle="' + id + '" ' +
            'aria-label="查看 API Key" title="查看 API Key">' + EYE_ICON + '</button>' +
            '</div>';
    }

    const EYE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/>' +
        '<circle cx="12" cy="12" r="3"/></svg>';

    const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M10.6 5.2A9.8 9.8 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1"/>' +
        '<path d="M6.2 6.2A17 17 0 0 0 2 12s3.5 7 10 7a9.6 9.6 0 0 0 4.3-1"/>' +
        '<path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>' +
        '<line x1="2" y1="2" x2="22" y2="22"/></svg>';

    function renderTuziAccountView(host) {
        host.innerHTML = '<div id="sdTuziPanelHost"></div>';
        if (window.MagpieApiConfigTuzi) {
            const tuziHost = el('sdTuziPanelHost');
            if (tuziHost) window.MagpieApiConfigTuzi.open(tuziHost);
        }
    }

    // ── Pixso bridge launcher / status ───────────────────────────────
    // Browser JS cannot spawn the local `plugin-cli dev` process (that would
    // require a local server helper), so this view probes http://localhost:5201
    // and gives the user a one-click Pixso Web entry plus the exact command to
    // start the bridge when it is offline. The panel itself lives in Pixso;
    // there is no way for a web page to open a plugin iframe inside another
    // web app directly.

    const PIXSO_DEV_URL = 'http://localhost:5201';
    const PIXSO_WEB_URL = 'https://pixso.cn/';
    const PIXSO_STATUS = {
        backend: null, dev: null, checking: false, launching: false, message: '',
    };

    function renderPixsoBridgeView(host) {
        host.classList.remove('sd-content-panel--providers', 'sd-content-panel--detail');
        host.classList.add('sd-content-panel--compact');
        const backendOnline = PIXSO_STATUS.backend === true;
        const devOnline = PIXSO_STATUS.dev === true;
        const ready = backendOnline && devOnline;
        const statusTone = ready ? 'ok' : (PIXSO_STATUS.checking ? 'pending' : 'off');
        const statusText = PIXSO_STATUS.checking
            ? '正在检测…'
            : (ready
                ? '已就绪 · 素材面板可打开'
                : (!devOnline ? '插件服务未启动' : 'Magpie 服务未就绪'));

        host.innerHTML =
            '<div class="sd-pixso">' +
            '  <div class="sd-pixso-hero">' +
            '    <div class="sd-pixso-hero-head">' +
            '      <div>' +
            '        <div class="sd-pixso-eyebrow">MAGPIE ↔ PIXSO WEB</div>' +
            '        <h2 class="sd-pixso-title">素材面板联动</h2>' +
            '        <p class="sd-pixso-sub">把 Magpie 图库与 Pixso 画布连起来，支持图片插入与画布图层回存。</p>' +
            '      </div>' +
            '      <span class="sd-pixso-badge sd-pixso-badge--' + statusTone + '">' +
            '        <i></i>' + esc(statusText) + '</span>' +
            '    </div>' +
            '    <div class="sd-pixso-checks">' +
            '      <div class="sd-pixso-check"><span class="sd-pixso-dot ' + (backendOnline ? 'is-on' : '') + '"></span>Magpie 后端 <code>127.0.0.1:8899</code><b>' + (backendOnline ? '在线' : '离线') + '</b></div>' +
            '      <div class="sd-pixso-check"><span class="sd-pixso-dot ' + (devOnline ? 'is-on' : '') + '"></span>插件服务 <code>localhost:5201</code><b>' + (devOnline ? '在线' : '离线') + '</b></div>' +
            '    </div>' +
            '    <div class="sd-pixso-actions">' +
            '      <button type="button" class="sd-button sd-pixso-primary" data-pixso-action="launch"' + (PIXSO_STATUS.launching ? ' disabled' : '') + '>' + (PIXSO_STATUS.launching ? '正在打开命令窗口…' : (devOnline ? '打开插件终端 ↗' : '启动插件服务')) + '</button>' +
            '      <button type="button" class="sd-button" data-pixso-action="pixso">打开 Pixso 网页版 ↗</button>' +
            '      <button type="button" class="sd-ghost-button" data-pixso-action="refresh">重新检测</button>' +
            '    </div>' +
            (PIXSO_STATUS.message ? '<div class="sd-pixso-notice">' + esc(PIXSO_STATUS.message) + '</div>' : '') +
            '  </div>' +

            '  <div class="sd-pixso-card">' +
            '    <div class="sd-pixso-card-head">' +
            '      <span class="sd-pixso-step">01</span>' +
            '      <h3>一键启动插件终端</h3>' +
            '    </div>' +
            '    <p>点上面的 <b>启动插件服务</b>，Magpie 会直接弹出一个命令窗口运行 <code>npm run dev</code>，无需自己打开终端或输入命令。窗口里能看到热更新日志，关闭窗口即停止插件服务。</p>' +
            '    <div class="sd-pixso-hint">服务已在 5201 端口运行时，按钮会变成「打开插件终端」，避免重复启动。</div>' +
            '  </div>' +

            '  <div class="sd-pixso-card">' +
            '    <div class="sd-pixso-card-head">' +
            '      <span class="sd-pixso-step">02</span>' +
            '      <h3>在 Pixso 里打开「Magpie 素材面板」</h3>' +
            '    </div>' +
            '    <ol class="sd-pixso-steps">' +
            '      <li>点 <b>打开 Pixso 网页版</b>，进入任意设计文件。</li>' +
            '      <li>打开顶部 <b>插件</b> 面板，点击右上角 <b>开发插件</b>（本地开发调试开关）。</li>' +
            '      <li>在已监听 <code>localhost:5201</code> 的插件列表中运行 <b>Magpie 素材面板</b>。</li>' +
            '      <li>之后每次使用，从 <b>插件 → 最近使用 / 我的插件</b> 点开即可；若面板空白，重新点一次开发插件。</li>' +
            '    </ol>' +
            '  </div>' +

            '  <div class="sd-pixso-card">' +
            '    <div class="sd-pixso-card-head">' +
            '      <span class="sd-pixso-step">03</span>' +
            '      <h3>桥接令牌与常见问题</h3>' +
            '    </div>' +
            '    <p>插件首次载入会自动从 Magpie 读取桥接令牌，用于把画布图层保存到图库，无需手动填写。想轮换令牌可删除图库目录下的 <code>.pixso-bridge-token</code> 文件后重启 Magpie。</p>' +
            '    <div class="sd-pixso-hint">如果启动失败：确认 <code>pixso-plugin/node_modules</code> 已安装（缺失时在命令窗口运行 <code>npm install</code>），并且 5201 端口没有被其他程序占用。</div>' +
            '  </div>' +
            '</div>';

        host.querySelectorAll('[data-pixso-action]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const action = btn.dataset.pixsoAction;
                if (action === 'refresh') {
                    refreshPixsoStatus();
                } else if (action === 'launch') {
                    launchPixsoDev();
                } else if (action === 'pixso') {
                    window.open(PIXSO_WEB_URL, '_blank', 'noopener');
                }
            });
        });
    }

    function launchPixsoDev() {
        if (PIXSO_STATUS.launching) return Promise.resolve();
        PIXSO_STATUS.launching = true;
        PIXSO_STATUS.message = '';
        const main = el('sdMain');
        if (main && ApiConfigState.view === 'pixso') renderPixsoBridgeView(main);
        return apiFetch('/api/pixso-bridge/start', { method: 'POST' })
            .then((data) => {
                PIXSO_STATUS.launching = false;
                PIXSO_STATUS.message = data.message ||
                    (data.opened ? '已打开命令窗口，正在启动插件服务。' : '插件服务已经在运行中。');
                if (data.status) PIXSO_STATUS.dev = !!data.status.running;
                const target = el('sdMain');
                if (target && ApiConfigState.view === 'pixso') renderPixsoBridgeView(target);
                // The terminal takes a second or two to bind 5201.
                setTimeout(() => refreshPixsoStatus(), 1500);
            })
            .catch((err) => {
                PIXSO_STATUS.launching = false;
                PIXSO_STATUS.message = (err && err.message)
                    ? ('启动失败：' + err.message)
                    : '启动失败，请检查 Magpie 后端。';
                const target = el('sdMain');
                if (target && ApiConfigState.view === 'pixso') renderPixsoBridgeView(target);
            });
    }

    function probePixsoDevServer() {
        // No-cors mode: we only care whether localhost:5201 answers, so the
        // opaque response (status 0) still resolves when the server is up.
        return fetch(PIXSO_DEV_URL + '/', { mode: 'no-cors', cache: 'no-store' })
            .then(() => true)
            .catch(() => false);
    }

    function refreshPixsoStatus() {
        if (PIXSO_STATUS.checking) return Promise.resolve();
        PIXSO_STATUS.checking = true;
        const main = el('sdMain');
        if (main && ApiConfigState.view === 'pixso') renderPixsoBridgeView(main);
        return Promise.all([
            apiFetch('/api/stats').then(() => true).catch(() => false),
            probePixsoDevServer(),
        ]).then(([backend, dev]) => {
            PIXSO_STATUS.backend = backend;
            PIXSO_STATUS.dev = dev;
            PIXSO_STATUS.checking = false;
            if (!dev && !PIXSO_STATUS.launching) {
                PIXSO_STATUS.message = '插件服务未启动：点「启动插件服务」打开命令窗口。';
            } else if (!backend) {
                PIXSO_STATUS.message = 'Magpie 后端未响应，请确认服务正在 8899 端口运行。';
            }
            const target = el('sdMain');
            if (target && ApiConfigState.view === 'pixso') renderPixsoBridgeView(target);
        });
    }

    /**
     * The status line under the proxy mode: which route is ACTUALLY in
     * use, and the measurement behind the decision.
     *
     * Examples:
     *   自动 ← 跟随系统代理（直连探测失败：ConnectTimeout，耗时 8421ms！ 
     *   自动 ← 直连（探测成功：HTTP 200！ 42ms！ 
     *   跟随系统代理（手动指定）
     *
     * When nothing has been probed yet the line says so instead of
     * guessing – the probe is lazy and only runs on the first real
     * request.
     */
    function renderProxyStatus(provider) {
        const status = ApiConfigState.proxyStatus || {};
        const channel = (status.channels || []).find(
            (item) => item.id === provider.id);
        const mode = normalizeProxyMode(provider.proxyMode);
        const inherits = mode === PROXY_MODE_INHERIT;
        // The global default the channel resolves to – shown instead of the
        // bare 「继承全局设置」 label, because that is the answer the user
        // actually wants: which route will be used?
        const globalMode = status.defaultMode || 'auto';
        const configured = inherits
            ? PROXY_MODE_INHERIT_LABEL + '（' +
                (PROXY_MODE_LABELS[globalMode] || PROXY_MODE_LABELS.auto) + '）'
            : (PROXY_MODE_LABELS[mode] || PROXY_MODE_LABELS.auto);

        if (!channel) {
            return '<span class="sd-field-hint sd-proxy-status">' +
                esc(mode === 'auto'
                    ? '尚未探测，首次请求时自动判定线路。'
                    : configured + (inherits ? '' : '（手动指定）')) +
                '</span>';
        }

        const effective = PROXY_MODE_LABELS[channel.effectiveMode] || channel.effectiveMode;
        const probe = channel.probe;
        const reason = probe
            ? probe.reason + (probe.latencyMs ? '，耗时 ' + probe.latencyMs + 'ms' : '')
            : '尚未探测，首次请求时自动判定线路。' ;

        // The measurement is ALWAYS shown, not only in 「自动」 mode.
        //
        // The probe measures ONE thing: can this origin be reached
        // directly? That answer is useful whatever the mode is – a
        // 「跟随系统代理」 channel whose origin IS reachable directly is
        // exactly the case the user wants to see, because that is the
        // channel worth switching to 直连. Hiding the measurement behind
        // 「自动」 made 「重新探测全部」 look like it did nothing.
        const head = mode === 'auto'
            ? '当前生效：' + effective
            : configured + (inherits ? '' : '（手动指定）');
        // The channel's OWN address. Showing only the probed host made
        // every channel look like it pointed at `api.tu-zi.com`, because
        // the probe is per HOST and six channels share it.
        const address = channel.baseUrl || channel.origin || '';
        return '<span class="sd-field-hint sd-proxy-status">' +
            esc(head) + '（' + esc(reason) + '）' +
            (address ? ' <span class="sd-proxy-status__addr">地址：' + esc(address) + '</span>' : '') +
            ' <a href="javascript:void(0)" data-sd-proxy-reprobe="' + esc(provider.id) +
            '" data-sd-proxy-origin="' + esc(channel.origin || '') + '">重新探测</a>' +
            '</span>';
    }

    /**
     * The result of 「重新探测全部」 – a row per channel.
     *
     * Without this the button was invisible: the click re-measured every
     * channel, but only the channel whose detail panel was open showed a
     * result, so the six other measurements never reached the screen and
     * the click looked like a no-op.
     *
     * The panel only appears AFTER a 「重新探测全部」 click – it is the
     * answer to that question, not a permanent dashboard. The per-channel
     * status line under the dropdown keeps the single-channel answer.
     */
    function renderProxyProbeSummary() {
        const summary = ApiConfigState.proxyProbeSummary;
        if (!summary || !summary.length) return '';
        const rows = summary.map((item) => {
            const ok = item.mode === 'off';
            const badge = ok ? '可直连' : '需代理';
            // The channel's OWN address, not just the host. Six channels
            // share the host `api.tu-zi.com`, and a table of hosts made
            // every row look like it pointed at the same place.
            const address = item.baseUrl || item.origin || '';
            // When several channels sit on one host they SHARE the one
            // measurement – saying so is honest, and it explains why the
            // rows carry identical timings.
            const sharedNote = item.shared
                ? '<span class="sd-proxy-summary__shared" title="与其它渠道共用同一主机，共用同一次探测">共用主机</span>'
                : '';
            return '<tr>' +
                '<td class="sd-proxy-summary__name">' + esc(item.name || item.origin) + '</td>' +
                '<td class="sd-proxy-summary__origin" title="实际探测的主机：' +
                    esc(item.origin || '') + '">' + esc(address) + sharedNote + '</td>' +
                '<td><span class="sd-proxy-summary__badge sd-proxy-summary__badge--' +
                    (ok ? 'ok' : 'warn') + '">' + badge + '</span></td>' +
                '<td class="sd-proxy-summary__reason">' + esc(item.reason) +
                    (item.latencyMs ? '（' + esc(String(item.latencyMs)) + 'ms）' : '') + '</td>' +
                '</tr>';
        }).join('');
        const direct = summary.filter((item) => item.mode === 'off').length;
        // How many DISTINCT hosts were measured – the probe is per host, so
        // this is the real number of network round-trips.
        const hosts = new Set(summary.map((item) => item.origin).filter(Boolean));
        const head = '探测结果：' + esc(String(summary.length)) + ' 个渠道（' +
            esc(String(hosts.size)) + ' 个主机），' +
            esc(String(direct)) + ' 个可直连，' +
            esc(String(summary.length - direct)) + ' 个需代理';
        return '<div class="sd-proxy-summary">' +
            '<div class="sd-proxy-summary__head">' + head + '</div>' +
            '<table class="sd-proxy-summary__table"><thead><tr>' +
            '<th>渠道</th><th>地址</th><th>结果</th><th>说明</th>' +
            '</tr></thead><tbody>' + rows + '</tbody></table>' +
            '</div>';
    }

    /**
     * The proxy mode field – ONE dropdown, no second selector.
     *
     * The proxy is a property of the MACHINE, not of a channel: the same
     * Clash configuration applies to every upstream. A channel override
     * is the exception, not the rule.
     *
     * There used to be TWO selectors – a standalone 「默认代理模式」 bar
     * above the section and the 「代理模式」 field inside it. They are now
     * ONE control:
     *
     *   代理模式  [自动 | 跟随系统代理 | 直连 | 继承全局设置]   重新探测全部
     *
     * The dropdown is the CHANNEL's mode (id `sdPProxyMode`). The global
     * machine-level default is not a second dropdown any more – when the
     * channel sits on 「继承全局设置」 the field shows which global value it
     * resolves to, and picking that value in the dropdown writes it back to
     * the global setting.
     */
    function renderProxyModeField(provider) {
        const status = ApiConfigState.proxyStatus || {};
        const def = status.defaultMode || 'auto';
        const mode = normalizeProxyMode(provider.proxyMode);
        const inherits = mode === PROXY_MODE_INHERIT;
        // While the channel follows the global default, the dropdown shows
        // the GLOBAL value: changing it then changes the default itself.
        // Once the user picks an explicit mode the dropdown is the
        // channel's own again.
        const selected = inherits ? def : mode;
        return field('代理模式',
            '<div class="sd-proxy-row">' +
                selectHtml('sdPProxyMode',
                    ['auto', 'system', 'off', PROXY_MODE_INHERIT],
                    selected,
                    Object.assign({}, PROXY_MODE_LABELS, {
                        [PROXY_MODE_INHERIT]: PROXY_MODE_INHERIT_LABEL,
                    })) +
                // The channel is inheriting: the dropdown above IS the global
                // default, so the row spells that out.
                (inherits
                    ? '<span class="sd-field-hint sd-proxy-row__note">当前跟随全局默认：' +
                        esc(PROXY_MODE_LABELS[def] || PROXY_MODE_LABELS.auto) +
                        '（在本下拉框中选择即可修改全局默认）</span>'
                    : '') +
                '<a href="javascript:void(0)" class="sd-proxy-row__reprobe' +
                    (ApiConfigState.proxyReprobing ? ' sd-proxy-row__reprobe--busy' : '') +
                    '" data-sd-proxy-reprobe-all="1">' +
                    (ApiConfigState.proxyReprobing ? '正在探测…' : '重新探测全部') +
                '</a>' +
            '</div>' +
            '<span class="sd-field-hint">自动会实测一次直连能否连通，选出可用的线路；' +
            '跟随系统代理会读取系统梯子代理；直连则完全忽略它们。'  +
            '代理同时作用于结果图的下载。选择「继承全局设置」时，' +
            '本渠道使用所有渠道共用的全局默认值。</span>' +
            // The measured answer. This is what tells the user WHICH
            // route is actually in use – the question was "how do I
            // know whether to follow the system proxy or connect
            // directly", and the honest answer is to show the
            // measurement instead of making them guess.
            renderProxyStatus(provider) +
            // The result of the LAST 「重新探测全部」 – every channel, not
            // just the one on screen.
            renderProxyProbeSummary(), true);
    }

    function renderProviderDetail(host, compactMode) {
        const provider = selectedProvider();
        if (!provider) {
            host.innerHTML = '<div class="sd-placeholder"><div class="sd-placeholder-title">尚未添加供应商</div>' +
                '<div class="sd-placeholder-desc">点击左侧「新增」开始配置 API 地址与密钥、</div></div>';
            return;
        }

        // OpenTu renderProviderDetail renders the provider sections inside
        // `content-panel--providers` (settings-dialog.tsx:3310-3435), which
        // zeroes the panel padding and lets each section own its border.
        host.classList.add('sd-content-panel--providers');
        if (compactMode) host.classList.add('sd-content-panel--detail');
        host.innerHTML =
            (compactMode ? compactStageHeader('供应商配置' ,
                '进入详情后再编辑接口信息、密钥和模型同步配置。' ,
                '返回供应商目录' , 'sdCompactBack') : '') +
            renderProfileHero(provider) +
            renderBaseSection(provider) +
            renderPricingSection(provider) +
            renderCompatCard(provider) +
            renderModelsSection(provider);

        if (compactMode) {
            const back = el('sdCompactBack');
            if (back) {
                back.addEventListener('click', () => {
                    ApiConfigState.compactProviderMode = 'catalog';
                    render();
                });
            }
        }

        bindProviderDetail(provider, host);
        // The key field renders as an empty box with a masked placeholder
        // until this fills it – the list endpoint never carries the plaintext.
        prefillSecret(provider, host);
    }

    // OpenTu settings-dialog.tsx:2058-2076 / 2919-2938 – the compact detail
    // stage opens with a 「返回「 pill and a short explanation of what the
    // detail stage is for.
    function compactStageHeader(eyebrow, text, backLabel, backId) {
        return '<div class="sd-compact-stage-header">' +
            '<button type="button" class="sd-compact-back" id="' + esc(backId) + '">' +
            CHEVRON_LEFT_ICON +
            '<span>' + esc(backLabel) + '</span>' +
            '</button>' +
            '<div class="sd-compact-stage-copy">' +
            '<span class="sd-compact-stage-eyebrow">' + esc(eyebrow) + '</span>' +
            '<p class="sd-compact-stage-text">' + esc(text) + '</p>' +
            '</div>' +
            '</div>';
    }

    // OpenTu settings-dialog.tsx:3252-3298 – avatar + name + inline meta row
    // (type label / 启用·停用 / model count / 已保存·未保存), and a 删除
    // danger button pinned to the right of the panel header. There is no
    // toggle switch here; OpenTu is stateless-toggle-free and deletes from the
    // header, so we mirror that exactly.
    function renderProfileHero(provider) {
        const modelCount = (provider.models || []).length;
        // Same rule as the 模型 section: a saved count is meaningless while the
        // supplier has no key, because the list was never fetched from it.
        const modelCountHtml = providerHasKey(provider)
            ? '<span>' + modelCount + ' 个模型</span>'
            : '';
        const typeLabel = PROVIDER_TYPE_LABELS[provider.providerType] || provider.providerType || '';
        const draftLabel = ApiConfigState.dirty ? '未保存'  : '已保存' ;
        return '<div class="sd-section sd-section--compact">' +
            '<div class="sd-panel-header">' +
            '<div class="sd-profile-hero">' +
            '<span class="sd-provider-avatar sd-provider-avatar--large sd-provider-avatar--' +
            avatarTone(provider) + '">' + esc(initialOf(provider.name)) + '</span>' +
            '<div>' +
            '<h3 class="sd-section-title" id="sdHeroName">' + esc(provider.name || '未命名供应商') + '</h3>' +
            '<div class="sd-inline-meta">' +
            '<span>' + esc(typeLabel) + '</span>' +
            '<span>' + (provider.enabled ? '启用' : '停用') + '</span>' +
            modelCountHtml +
            '<span id="sdSaveStateChip">' + draftLabel + '</span>' +
            '</div></div></div>' +
            // OpenTu renderProviderForm (settings-dialog.tsx:3289-3297) renders
            // the 删除 button only for unmanaged profiles. The built-in default
            // channel is the library's floor – every preset route resolves
            // through it – so it must not be deletable. The context menu
            // already enforced this; the hero button did not, which is how
            // the default channel could be removed from its own detail page.
            (isManagedProvider(provider.id) ? '' :
                '<button class="sd-danger-button" id="sdDeleteProvider">删除</button>') +
            '</div></div>';
    }

    // 基础配置 uses stacked labels (see the reference screenshot): every label
    // sits ABOVE its control, left-aligned, with hint copy underneath, instead
    // of the old left-hand label rail.
    //
    // The grid remains TWO columns, so the only two fields rendered WITHOUT
    // `sd-field--full` – 名称 and 接口类型 – share the first row. Everything
    // else spans both columns.
    //
    // Order: 名称 / 接口类型 (row 1), then 图片接口格式 / 异步开关 / 图标 URL /
    // API 地址, then the endpoint panel (Tuzi profiles only), and finally
    // API Key – which sits BELOW the endpoint panel with its 获取模型 button.
    //
    // There is still no 协议 or 鉴权方式 field: authType is derived from
    // providerType (inferAuthTypeForProviderType, settings-dialog.tsx:952-956 ← 
    // always 'bearer'), so exposing a picker would diverge from the reference.
    function renderBaseSection(provider) {
        const compatHint = imageApiCompatibilityHint(provider);
        return '<div class="sd-section sd-section--base">' +
            '<div class="sd-section-header"><div>' +
            '<h3 class="sd-section-title">基础配置</h3>' +
            '</div></div>' +
            '<div class="sd-grid sd-grid--stacked">' +
            // Row 1 – 名称 + 接口类型 share this row (no `full` flag).
            field('名称', '<input class="sd-input" id="sdPName" type="text" value="' + esc(provider.name) +
                '" placeholder="例如：OpenAI 官方">') +
            field('接口类型', selectHtml('sdPType',
                (ApiConfigState.meta.providerTypes || []).map((t) => t.value),
                provider.providerType, PROVIDER_TYPE_LABELS)) +
            // 图片接口格式 carries a hint line (settings-dialog.tsx:3363-3388).
            field('图片接口格式', selectHtml('sdPImageCompat',
                ApiConfigState.meta.imageApiCompatibility,
                normalizeImageApiCompatibility(provider.imageApiCompatibility),
                IMAGE_API_COMPATIBILITY_LABELS) +
                '<span class="sd-field-hint">' + esc(compatHint) + '</span>', true) +
            // 异步开关 stays a compact inline row on one line, with the hint
            // spanning the full width below (settings-dialog.tsx:3391-3420).
            '<div class="sd-field sd-field--full sd-async-row">' +
            '<label class="sd-async-label">' +
            // Copy first, switch after it – the toggle sits at the END of the
            // sentence, not in front of it.
            '<span class="sd-label sd-async-text">图片优先使用异步接口（实验功能，建议不要开，还未上线）</span>' +
            '<span class="sd-switch"><input type="checkbox" id="sdPAsync"' +
            (provider.preferAsyncImageEndpoint ? ' checked' : '') + '>' +
            '<span class="sd-switch__track"><span class="sd-switch__handle"></span></span>' +
            '</span>' +
            '</label>' +
            '<span class="sd-field-hint sd-async-hint">开启后，支持异步接口的图片模型将优先使用 /v1/videos 异步接口生成</span>' +
            '</div>' +
            // 图标 URL carries a helper line (settings-dialog.tsx:2244-2263).
            field('图标 URL', '<input class="sd-input" id="sdPIconUrl" type="url" value="' +
                esc(provider.iconUrl || '') + '" placeholder="可选，留空时自动生成默认图标 >' +
                '<span class="sd-field-hint">支持填写远程图片地址；未填写时将根据供应商名称生成默认图标。</span>', true) +
            // The API 地址 field carries the endpoint panel BELOW its input,
            // inside the same field block – OpenTu settings-dialog.tsx:3484-3500
            // nests the panel right under the `API 地址` input, and only for
            // a Tuzi profile (`isSelectedTuziProfile ? – : null`).
            //
            // The panel used to be a SIBLING of this field, which put it
            // below the 代理模式 / 保留原图 controls instead of directly
            // under the address it manages.
            //
            // It is a `fieldColumn`, not a `field`: the panel brings its own
            // 测选 / 、 、 buttons, which a `<label>` may not wrap.
            fieldColumn('API 地址', '<input class="sd-input" id="sdPBaseUrl" type="text" value="' +
                // OpenTu uses TUZI_PROVIDER_DEFAULT_BASE_URL as the placeholder
                // (settings-dialog.tsx:3457) – the same address the default
                // channel is seeded with, so the hint reads the same on every
                // profile.
                esc(provider.baseUrl) + '" placeholder="' +
                esc(TUZI_PROVIDER_DEFAULT_BASE_URL) + '">' +
                (shouldShowEndpointPanel(provider) ? renderEndpointPanel(provider) : ''), true, 'sdPBaseUrl') +
            // The proxy mode – ONE field that carries the channel override
            // AND the machine-level default, plus the 「重新探测全部」 button.
            //
            //   自动       – measure the route once, use the one that works
            //   跟随系统   – always read the system proxy variables
            //   直连       – always connect directly
            //   继承全局   – follow the global default
            //
            // The mode exists because the proxy has to reach the *download*
            // of the result picture too, not only the API call. The old code
            // ignored the channel proxy for the download, so the picture was
            // fetched straight from the CDN – a plain connection that fails
            // on the machines that need the proxy.
            renderProxyModeField(provider) +
            // The OpenTu 「保留原图」 switch
            // (``AI_KEEP_ORIGINAL_IMAGE_ENABLED``). With it on, a reference
            // image travels uncompressed – every detail survives, the upload
            // and the generation get noticeably slower.
            //
            // The speed reminder is tied to the switch with
            // ``aria-describedby`` (OpenTu ``AIInputBar.tsx:8748``), so a
            // screen reader reads the warning with the control.
            '<div class="sd-field sd-field--full sd-async-row">' +
            '<label class="sd-async-label">' +
            '<span class="sd-label sd-async-text">保留原图</span>' +
            '<span class="sd-switch"><input type="checkbox" id="sdPKeepOriginal"' +
            ' aria-describedby="sdPKeepOriginalHint"' +
            (provider.keepOriginalImage ? ' checked' : '') + '>' +
            '<span class="sd-switch__track"><span class="sd-switch__handle"></span></span>' +
            '</span>' +
            '</label>' +
            '<span class="sd-field-hint sd-async-hint" id="sdPKeepOriginalHint">' +
            '开启后参考图不压缩直接上传，' +
            '保留全部细节，但上传和生成可能明显变慢。关闭时超过 1MB 的参考图会自动压缩。</span>' +
            '</div>' +
            // API Key now lives BELOW the endpoint panel. The 获取模型 button
            // shares the row (tsx:3703-3769) and the label carries a HoverTip
            // explaining where to mint a key.
            apiKeyFieldHtml(provider) +
            '</div>';
    }

    // OpenTu settings-dialog.tsx:3641-3700 – API Key label + info tooltip. The
    // 获取模型 button is gated on `canManageModels` (tsx:747, 2395-2397), which
    // is the same flag that decides whether the model search toolbar renders.
    function apiKeyFieldHtml(provider) {
        const canManageModels = providerHasKey(provider);
        return fieldColumn('API Key',
            '<div class="sd-api-key-row">' +
            secretHtml('sdPApiKey', provider) +
            '<button class="sd-button sd-button--fetch" id="sdFetchModels"' +
            (canManageModels ? '' : ' disabled') + '>获取模型</button>' +
            '</div>' +
            '<div class="sd-api-key-help" id="sdApiKeyHelp" hidden>' +
            '您可以从 <a href="https://api.tu-zi.com/token" target="_blank" rel="noopener noreferrer">api.tu-zi.com/token</a>' +
            ' 获取 API Key，然后粘贴到上方输入框。'  +
            '</div>', true, 'sdPApiKey');
    }

    // OpenTu normalizeImageApiCompatibilityForDisplay (settings-dialog.tsx:271-289)
    // – legacy `tuzi-compatible` folds into `tuzi-gpt-image`, anything unknown
    // falls back to `auto`.
    function normalizeImageApiCompatibility(value) {
        if (value === 'openai-gpt-image' || value === 'tuzi-gpt-image' ||
            value === 'openai-compatible-basic') {
            return value;
        }
        if (value === 'tuzi-compatible') return 'tuzi-gpt-image';
        return 'auto';
    }

    // OpenTu resolveAutoImageApiCompatibilityForDisplay (settings-dialog.tsx:291-305)
    function resolveAutoImageApiCompatibility(provider) {
        const baseUrl = String(provider.baseUrl || '').trim().toLowerCase();
        if (baseUrl.includes('api.openai.com')) return 'openai-gpt-image';
        if (baseUrl.includes('.tu-zi.com')) return 'tuzi-gpt-image';
        return 'openai-compatible-basic';
    }

    // OpenTu getImageApiCompatibilityHint (settings-dialog.tsx:307-326) – three
    // branches. When no profile is selected the caller passes a null provider
    // and gets the fallback copy from tsx:710-712.
    function imageApiCompatibilityHint(provider) {
        if (!provider) {
            return '同一个图片模型在不同 API Key 或网关下可能需要不同接口格式；不确定时使用自动。' ;
        }
        const stored = normalizeImageApiCompatibility(provider.imageApiCompatibility);
        if (stored === 'auto') {
            return '默认推荐显式选择 OpenAI GPT Image；如果保留自动模式，GPT Image 模型当前会解析为 ' +
                (IMAGE_API_COMPATIBILITY_LABELS[resolveAutoImageApiCompatibility(provider)] || '') + '。' ;
        }
        if (stored === 'openai-gpt-image') {
            return '默认推荐模式。适用于官方 GPT Image 请求格式，也便于后续继续扩展官方图生图能力。' ;
        }
        return '同一个图片模型在不同 API Key 或网关下可能需要不同接口格式；当前已固定为 ' +
            (IMAGE_API_COMPATIBILITY_LABELS[stored] || stored) + '。' ;
    }

    // OpenTu DEFAULT_*_MODEL_ID (constants/model-config.ts:1564-1622). Magpie has
    // no equivalent global model picker – the active preset's routes carry the
    // same information, so the compat card falls back to these when a route is
    // empty. The text fallback mirrors ``api_config.DEFAULT_TEXT_MODEL`` on the
    // server, so the card and the conversation assistant agree.
    const DEFAULT_IMAGE_MODEL_ID = 'gpt-image-2.5-sunburst';
    const DEFAULT_VIDEO_MODEL_ID = 'seedance-1.5-pro';
    const DEFAULT_TEXT_MODEL_ID = 'deepseek-v4.1-flash-1017';
    const DEFAULT_AUDIO_MODEL_ID = 'suno_music';

    // OpenTu's 「兼容默认模型。 card (settings-dialog.tsx:2421-2433) is shown
    // only for the legacy default profile. `imageModelName` there is the global
    // picker state; Magpie's equivalent is the active preset's image route.
    function activePresetRoute(key, fallback) {
        const presets = ApiConfigState.presets || [];
        // The ACTIVE preset is the one that defines the global defaults – 
        // falling back to the first preset in the list would report the
        // routes of a preset the user never activated.
        const active = presets.find((p) => p.active)
            || presets.find((p) => p.id === ApiConfigState.activePresetId);
        const value = active ? String(active[key] || '').trim() : '';
        return value || fallback;
    }

    function renderCompatCard(provider) {
        if (provider.id !== DEFAULT_PROVIDER_ID) return '';
        // Nothing here is trustworthy without a key: every route falls back to
        // the hardcoded DEFAULT_*_MODEL_ID constants, so showing the card before
        // the key exists advertises four models the supplier was never asked for.
        if (!providerHasKey(provider)) return '';
        return '<div class="sd-section sd-section--compact">' +
            '<div class="sd-compat-card">' +
            '<div class="sd-compat-title">兼容默认模型</div>' +
            '<div class="sd-compat-meta">' +
            '<span>图片：'  + esc(activePresetRoute('imageRoute', DEFAULT_IMAGE_MODEL_ID)) + '</span>' +
            '<span>视频：'  + esc(activePresetRoute('videoRoute', DEFAULT_VIDEO_MODEL_ID)) + '</span>' +
            '<span>音频：'  + esc(activePresetRoute('audioRoute', DEFAULT_AUDIO_MODEL_ID)) + '</span>' +
            '<span>文本：'  + esc(activePresetRoute('textRoute', DEFAULT_TEXT_MODEL_ID)) + '</span>' +
            '</div>' +
            '</div>' +
            '</div>';
    }

    // `.sd-endpoint-list` is a scroll box (max-height 260px, see
    // api-config.css), so any repaint of the panel – which happens on every
    // row click – replaces the element and throws the scroll offset away.
    // Without this the list snapped back to the top mid-click: with 6
    // endpoints only 4 fit, so the rows the user could actually see changed
    // the instant they clicked one, and the next click landed on a different
    // endpoint. Capture the offset before the repaint and put it back after.
    function withEndpointScrollPreserved(host, repaint) {
        const list = host && host.querySelector('.sd-endpoint-list');
        const top = list ? list.scrollTop : 0;
        const left = list ? list.scrollLeft : 0;
        repaint();
        const next = host.querySelector('.sd-endpoint-list');
        if (next) {
            next.scrollTop = top;
            next.scrollLeft = left;
        }
    }

    // ── Endpoint selection · OpenTu parity ────────────────────────────
    //
    // OpenTu does NOT infer the active row from `provider.baseUrl`. It keeps
    // two pieces of state (settings-dialog.tsx:1737-1751):
    //
    //   selectedEndpointUrl     – the origin the user picked, kept verbatim
    //   endpointSelectionMode   – 'auto' | 'manual'
    //
    // and derives the painted row from `activeEndpoint`:
    //
    //   activeEndpoint = the option matching selectedEndpointUrl || bestEndpoint
    //   selected       = url === activeEndpoint.url ||
    //                    (mode === 'auto' && url === bestEndpoint.url)
    //
    // Two reasons this matters here:
    //
    // 1. Correctness. The old `provider.baseUrl.indexOf(origin) === 0` prefix
    //    test misfires: `https://api.tu-zi.com` is a prefix of
    //    `https://api.tu-zi.com.evil.example`, so a look-alike host can paint
    //    itself as the active row. Equality on the normalized origin cannot.
    //
    // 2. Latency. Selecting must not repaint the panel. `renderProviderDetail`
    //    replaces `host.innerHTML`, destroying the very row the user is
    //    clicking, so the browser never dispatches `click` (it requires
    //    mousedown and mouseup on the same node) and the first click is
    //    swallowed – the "must double-click to switch endpoints" symptom.
    function currentEndpointOrigin(provider) {
        return normalizeEndpointUrl(provider.baseUrl || '');
    }

    // ── Endpoint list: published sites + the ones added by hand ───────
    //
    // `endpointOptions` (settings-dialog.tsx:1344-1358) is the merge of the
    // published tuzi-api site list and the endpoints the user added by hand,
    // deduplicated on the normalized origin and in that order:
    //
    //     tuziApiEndpointOptions.forEach(push)
    //     customEndpointOptions.forEach(push)
    //
    // The published half is the module-level `ApiConfigState.endpointOptions`,
    // loaded once when the window opens. The custom half is the session
    // state `ApiConfigState.customEndpointOptions` – OpenTu keeps it in
    // React state and never persists it, because `ProviderProfile` has no
    // endpoint array field (settings-types.ts:40-56).
    //
    // The panel is only rendered for a TuZi profile (see
    // `shouldShowEndpointPanel`), so the published list always belongs to the
    // Tuzi gateways.
    function endpointListFor(provider) {
        const merged = [];
        const seen = Object.create(null);
        const push = (entry) => {
            const origin = normalizeEndpointUrl(endpointOriginOf(entry));
            if (!origin || seen[origin]) return;
            seen[origin] = true;
            merged.push(Object.assign({}, typeof entry === 'string' ? {} : entry, {
                origin: origin,
                // A published site is not removable; a hand-added one is.
                // OpenTu draws a dash in that slot for the former
                // (settings-dialog.tsx:3583-3597) and an ✅ for the latter.
                removable: entry && entry.removable === true,
            }));
        };
        (ApiConfigState.endpointOptions || []).forEach(push);
        (ApiConfigState.customEndpointOptions || []).forEach(push);
        return merged;
    }

    // `bestEndpoint` (settings-dialog.tsx:1360-1382): lowest measured latency,
    // else the first configured endpoint. Never a synthetic fallback – the
    // merge always yields the published sites even before the fetch lands.
    function bestEndpointOrigin(provider) {
        const endpoints = endpointListFor(provider);
        let best = null;
        endpoints.forEach((entry) => {
            const origin = endpointOriginOf(entry);
            const latency = ApiConfigState.endpointLatencies[origin];
            if (!latency || !latency.ok || latency.latency == null) return;
            if (!best || latency.latency < best.latency) best = { origin, latency: latency.latency };
        });
        if (best) return best.origin;
        return endpoints.length ? endpointOriginOf(endpoints[0]) : '';
    }

    function endpointOriginOf(entry) {
        return typeof entry === 'string' ? entry : (entry.origin || entry.url || '');
    }

    // The row that paints as active.
    //
    // OpenTu `activeEndpoint` (settings-dialog.tsx:1384-1386):
    //
    //     endpointOptions.find((e) => e.url === selectedEndpointUrl) || bestEndpoint
    //
    // The `selectedEndpointUrl` is re-resolved against the profile that is
    // open (settings-dialog.tsx:1729-1739), so it always belongs to the
    // current profile when the panel is painted.
    //
    // `syncSelectedEndpointOrigin` performs that resolution, so the value in
    // the state IS the profile's own. The only thing left is the fallback:
    // a profile whose address maps onto none of the configured options
    // highlights the fastest one – which is what OpenTu does too, since
    // `resolveEndpointSelectionUrl` returns the address itself when nothing
    // matches, and `find` then fails.
    function activeEndpointOrigin(provider) {
        const selected = ApiConfigState.selectedEndpointUrl;
        if (selected) return selected;
        const current = currentEndpointOrigin(provider);
        // The address may itself BE one of the options (the panel shows the
        // published sites, and the profile's address is often one of them).
        const matched = endpointListFor(provider).find((entry) =>
            normalizeEndpointUrl(endpointOriginOf(entry)) === normalizeEndpointUrl(current));
        if (matched) return normalizeEndpointUrl(endpointOriginOf(matched));
        return bestEndpointOrigin(provider) || current;
    }

    // `resolveEndpointSelectionUrl` (provider-endpoint-utils.ts:30-38):
    // map a stored API base URL back onto the endpoint that produced it, so a
    // profile loaded from disk highlights the right row instead of falling
    // through to the fastest endpoint.
    function resolveEndpointSelectionUrl(baseUrl, endpoints) {
        const normalizedApiBaseUrl = normalizeEndpointApiBaseUrl(baseUrl);
        const match = (endpoints || []).find((entry) =>
            normalizeEndpointApiBaseUrl(endpointOriginOf(entry)) === normalizedApiBaseUrl);
        return normalizeEndpointUrl(match ? endpointOriginOf(match) : baseUrl);
    }

    // Repaint ONLY the endpoint row list, leaving every other control in the
    // detail panel alone.
    //
    // The endpoint list is a self-contained widget: its rows carry their own
    // handlers and nothing outside the list reads their DOM. That makes it
    // safe to swap the list's inner HTML while the user is typing in the API
    // 地址 field above it – a full `renderProviderDetail` would replace that
    // input (and the caret with it).
    function refreshEndpointList(provider, host) {
        if (!provider || !host) return;
        const list = host.querySelector('.sd-endpoint-list');
        if (!list) return;
        const top = list.scrollTop;
        const left = list.scrollLeft;

        const endpoints = endpointListFor(provider);
        const mode = ApiConfigState.endpointSelectionMode || 'auto';
        const testing = ApiConfigState.speedTesting;
        const activeUrl = activeEndpointOrigin(provider);
        const bestOrigin = bestEndpointOrigin(provider);
        const rows = endpoints.map((entry) => endpointRowHtml(entry, {
            mode: mode,
            testing: testing,
            activeUrl: activeUrl,
            bestOrigin: bestOrigin,
        })).join('');

        list.innerHTML = rows || (ApiConfigState.endpointLoading
            ? '<div class="sd-model-empty"><span class="sd-endpoint-spinner"></span>正在加载端点–</div>'
            : '<div class="sd-model-empty">尚未配置端点 – 在下方输入地址后点击「 」添加。</div>');
        list.scrollTop = top;
        list.scrollLeft = left;

        // The toolbar shows the endpoint COUNT, so it has to follow.
        const countEl = host.querySelector('.sd-endpoint-count');
        if (countEl) countEl.textContent = endpoints.length + ' 个端点';

        // The new rows need their handlers.
        bindEndpointRows(host, provider);
    }

    // Re-resolve the selected row for the profile that is now open, mirroring
    // OpenTu's effect at settings-dialog.tsx:1729-1739:
    //
    //   setSelectedEndpointUrl(
    //     resolveEndpointSelectionUrl(profile.baseUrl, endpointOptions.map(e => e.url))
    //   )
    //
    // OpenTu stores ONE selection for the whole dialog, so switching profiles
    // re-resolves it from the new profile's base URL. The resolution runs
    // against the MERGED list (published sites + hand-added ones), because the
    // highlight is painted from that list.
    function syncSelectedEndpointOrigin(provider) {
        if (!provider) return;
        ApiConfigState.selectedEndpointUrl =
            resolveEndpointSelectionUrl(provider.baseUrl, endpointListFor(provider));
    }

    // Row click / Enter / Space. Mirrors `handleEndpointSelect(url, 'manual')`:
    // the click always means MANUAL, so picking an endpoint also un-checks
    // 自动选择 – same as OpenTu, where `setEndpointSelectionMode('manual')`
    // runs on every row activation.
    function handleEndpointSelect(provider, host, origin, mode) {
        const normalizedUrl = normalizeEndpointUrl(origin);
        const normalizedApiBaseUrl = normalizeEndpointApiBaseUrl(normalizedUrl);
        ApiConfigState.selectedEndpointUrl = normalizedUrl;
        ApiConfigState.endpointSelectionMode = mode || 'manual';
        // The mode belongs to the channel – it is stored WITH it, so the
        // choice survives a reopen of the window.
        provider.endpointMode = ApiConfigState.endpointSelectionMode;
        provider.baseUrl = normalizedApiBaseUrl;

        // Mirror the three places the choice is visible: the API 地址 field,
        // the 自动选择 checkbox, and the row highlight. Each is written in
        // place – no repaint, so the clicked row survives and the list does
        // not jump under the cursor.
        const baseUrlInput = el('sdPBaseUrl');
        if (baseUrlInput) baseUrlInput.value = normalizedApiBaseUrl;
        const autoBox = el('sdEndpointAuto');
        if (autoBox) autoBox.checked = ApiConfigState.endpointSelectionMode === 'auto';
        syncPricingUrlFromBase(provider, normalizedApiBaseUrl);
        paintEndpointSelection(provider, host, normalizedUrl);

        ApiConfigState.dirty = true;
        paintSaveState();
        schedulePersist();
    }

    // `paintEndpointSelection` flips `--selected` / `aria-selected` in place.
    // Kept separate from the handler so the auto-mode checkbox and the speed
    // test can reuse it after they change the active endpoint.
    function paintEndpointSelection(provider, host, activeUrl) {
        if (!host) return;
        const mode = ApiConfigState.endpointSelectionMode || 'auto';
        const best = bestEndpointOrigin(provider);
        host.querySelectorAll('[data-sd-endpoint]').forEach((row) => {
            const origin = row.dataset.sdEndpoint;
            const selected = origin === activeUrl ||
                (mode === 'auto' && !!best && origin === best);
            row.classList.toggle('sd-endpoint-row--selected', selected);
            row.setAttribute('aria-selected', selected ? 'true' : 'false');
        });
    }

    // One endpoint row. Shared by the initial panel paint and by
    // `refreshEndpointList`, so a row looks the same however it got there.
    function endpointRowHtml(entry, opts) {
        const origin = entry.origin;
        const name = entry.name || origin;
        const mode = opts.mode;
        const testing = opts.testing;
        const selected = origin === opts.activeUrl ||
            (mode === 'auto' && !!opts.bestOrigin && origin === opts.bestOrigin);
        const latency = ApiConfigState.endpointLatencies[origin];
        let latencyHtml = '<span class="sd-endpoint-row-latency">–</span>';
        if (latency) {
            const state = latency.state || 'failed';
            const text = latency.ok ? (latency.latency + ' ms') : '失败';
            latencyHtml = '<span class="sd-endpoint-row-latency sd-endpoint-row-latency--' + state + '">' +
                esc(text) + '</span>';
        } else if (testing) {
            // A run is in progress: the row shows the pending state
            // rather than the stale "–  that made the panel look dead.
            latencyHtml = '<span class="sd-endpoint-row-latency sd-endpoint-row-latency--pending">' +
                '<span class="sd-endpoint-spinner"></span>测速中</span>';
        }
        // role/tabindex make the row announce and accept keyboard selection, the way
        // a real listbox option does – the row is the hit target, not the
        // name inside it.
        return '<div class="sd-endpoint-row' + (selected ? ' sd-endpoint-row--selected' : '') +
            '" data-sd-endpoint="' + esc(origin) + '" role="option"' +
            ' aria-selected="' + (selected ? 'true' : 'false') +
            '" tabindex="0" title="点击使用此端点">' +
            '<span class="sd-endpoint-row-dot' + (testing ? ' sd-endpoint-row-dot--pending' : '') + '" style="background:' +
            (latency && latency.ok ? '#16a34a' : '#cbd5e1') + '"></span>' +
            '<span class="sd-endpoint-row-copy">' +
            '<span class="sd-endpoint-row-name">' + esc(name) + '</span>' +
            '<span class="sd-endpoint-row-url">' + esc(origin) + '</span>' +
            // settings-dialog.tsx:3554-3558 – the upstream site notes
            // ("主站点" / "cdn端  / –  render under the URL.
            (entry.description ? '<span class="sd-endpoint-row-desc">' + esc(entry.description) + '</span>' : '') +
            '</span>' + latencyHtml +
            // settings-dialog.tsx:3583-3597 – a published site cannot be
            // removed, so it wears a dash in the ✅ slot instead.
            (entry.removable
                ? '<button class="sd-endpoint-remove" data-sd-endpoint-remove="' + esc(origin) +
                  '" title="移除" aria-label="移除端点">✅</button>'
                : '<span class="sd-endpoint-remove-placeholder">–</span>') +
            '</div>';
    }

    function renderEndpointPanel(provider) {
        // The published sites plus the ones added by hand – see `endpointListFor`.
        const endpoints = endpointListFor(provider);
        const mode = ApiConfigState.endpointSelectionMode || 'auto';
        const testing = ApiConfigState.speedTesting;
        // OpenTu settings-dialog.tsx:3504-3507 – a row paints as selected when
        // it is the active endpoint, or when auto mode has parked the active
        // endpoint on the fastest one.
        const activeUrl = activeEndpointOrigin(provider);
        const bestOrigin = bestEndpointOrigin(provider);
        const rows = endpoints.map((entry) => endpointRowHtml(entry, {
            mode: mode,
            testing: testing,
            activeUrl: activeUrl,
            bestOrigin: bestOrigin,
        })).join('');

        const autoChecked = mode === 'auto' ? ' checked' : '';
        // The source label names where the list came from. The panel is only
        // rendered for a Tuzi gateway (see `shouldShowEndpointPanel`), so the
        // list is the published tuzi-api site list plus the hand-added ones
        // (settings-dialog.tsx:3508-3509 renders 「来源' tuzi-api、 .
        const sourceLabel = '来源：tuzi-api';
        // The outer spacing is owned by `.sd-section--base .sd-endpoint-panel`
        // in api-config.css – no inline margin here so the stylesheet wins.
        return '<div class="sd-endpoint-panel">' +
            '<div class="sd-endpoint-toolbar">' +
            '<div><div class="sd-endpoint-count">' + endpoints.length + ' 个端点</div>' +
            '<div class="sd-endpoint-source">' + esc(sourceLabel) + '</div></div>' +
            '<div class="sd-inline-row">' +
            '<label class="sd-endpoint-auto"><input type="checkbox" id="sdEndpointAuto"' + autoChecked +
            ' style="accent-color:var(--sd-accent)">自动选择</label>' +
            '<button class="sd-ghost-button sd-endpoint-test-btn" id="sdEndpointTest"' +
            (testing || endpoints.length === 0 ? ' disabled' : '') + '>' +
            (testing ? '<span class="sd-endpoint-spinner"></span>测速中' : '测速中' ) + '</button>' +
            '</div></div>' +
            // The first paint happens before the fetch resolves. Saying
            // 「尚未配置端点「 there would be a lie – the sites exist, we just
            // have not read them yet – so show the in-flight state instead.
            '<div class="sd-endpoint-list">' + (rows || (ApiConfigState.endpointLoading
                ? '<div class="sd-model-empty"><span class="sd-endpoint-spinner"></span>正在加载端点–</div>'
                : '<div class="sd-model-empty">尚未配置端点 – 在下方输入地址后点击「 」添加。</div>')) +
            '</div>' +
            '<div class="sd-endpoint-add">' +
            '<input class="sd-input" id="sdEndpointInput" type="text" placeholder="https://api.example.com">' +
            // A bare 、 、 that shares the 测选 button's shape – the label is
            // redundant with the row it sits in.
            '<button class="sd-ghost-button sd-endpoint-test-btn sd-endpoint-add-btn" id="sdEndpointAdd" ' +
            'title="添加端点" aria-label="添加端点">+</button>' +
            '</div>' +
            // settings-dialog.tsx:3632-3636 – a failed load still renders the
            // built-in table, with the reason shown underneath.
            (ApiConfigState.endpointLoadError
                ? '<div class="sd-endpoint-error">' + esc(ApiConfigState.endpointLoadError) + '</div>' : '') +
            // settings-dialog.tsx:3668-3673 – the reason the last 、 、 press
            // was rejected.
            (ApiConfigState.endpointAddError
                ? '<div class="sd-endpoint-error">' + esc(ApiConfigState.endpointAddError) + '</div>' : '') +
            '<div id="sdEndpointError"></div>' +
            '</div>';
    }

// OpenTu pricing-field-group.tsx:70-133 – the pricing block is *not* a titled
    // section: it is two stacked flex rows inside `.pricing-group`. It still
    // needs the section padding, though – `.sd-section` is what supplies the
    // 18px inline inset (`.sd-content-panel--providers .sd-section`), and
    // without it the pricing inputs hang 18px left of every field above them.
    function renderPricingSection(provider) {
        const groups = ApiConfigState.pricingGroups || [];
        const currentGroup = ApiConfigState.pricingGroup || provider.pricingGroup || 'default';
        const groupOptions = groups.map((g) =>
            '<option value="' + esc(g.id) + '"' + (g.id === currentGroup ? ' selected' : '') + '>' +
            esc(g.displayName || g.name || g.id) + '</option>').join('');
        // Show the pricing URL that will actually be used. When the supplier
        // has no explicit pricing URL the server derives one from the API
        // 地址 (`pricing.derive_pricing_url`), so display that derived value
        // instead of an empty box – otherwise the field looked unset even
        // though fetching prices worked.
        const effectivePricingUrl = String(provider.pricingUrl || '').trim() ||
            derivePricingUrl(provider.baseUrl);

        return '<div class="sd-section sd-pricing-group">' +
            '<div class="sd-pricing-row">' +
            '<label class="sd-field sd-field--column sd-pricing-url">' +
            '<span class="sd-label sd-label--stacked">模型价格 URL</span>' +
            '<input class="sd-input" id="sdPPricingUrl" type="text" value="' +
            esc(effectivePricingUrl) + '" placeholder="如 https://api.tu-zi.com/api/pricing">' +
            '</label>' +
            '<label class="sd-field sd-field--column sd-pricing-rate">' +
            '<span class="sd-label sd-label--stacked">¥/1USD</span>' +
            '<input class="sd-input" id="sdPCny" type="number" step="0.01" min="0" value="' +
            esc(provider.cnyPerUsd == null ? 1 : provider.cnyPerUsd) + '">' +
            '</label>' +
            '</div>' +
            '<div class="sd-pricing-row">' +
            (groups.length ? '<label class="sd-field sd-field--column sd-pricing-group-select">' +
                '<span class="sd-label sd-label--stacked">当前分组</span>' +
                '<select class="sd-select" id="sdPPricingGroup">' + groupOptions + '</select>' +
                '</label>' : '<div class="sd-pricing-group-select sd-pricing-group-select--empty"></div>') +
            '<button class="sd-button sd-button--fetch sd-pricing-fetch" id="sdFetchPricing"' +
            ((ApiConfigState.pricingFetching || !effectivePricingUrl) ? ' disabled' : '') +
            '>' + (ApiConfigState.pricingFetching ? '同步中'  : '获取价格') + '</button>' +
            '</div>' +
            '<div id="sdPricingResult"></div>' +
            '</div>';
    }

    // OpenTu model-pricing-service.ts:532-597 – buildModelPriceParts /
    // formatModelPrice / formatModelPriceSummary. The panel shows the first two
    // parts (summary) and reveals everything on hover (detail).
    function priceParts(price) {
        if (!price) return [];
        const yuan = (value) => '¥' + Number(value).toFixed(2);

        if (price.billingType === 'tiered' && price.tieredCny && price.tieredCny.length) {
            return price.tieredCny.map(
                (tier) => tier.label + ' ' + yuan(tier.perSecondCny) + '/秒'
            );
        }
        if (price.billingType === 'second' && price.flatCny != null && price.flatCny > 0) {
            return [yuan(price.flatCny) + '/秒'];
        }
        if (price.billingType === 'flat' && price.flatCny != null && price.flatCny > 0) {
            return [yuan(price.flatCny) + '/次' ];
        }
        if (price.billingType === 'token' &&
            price.inputCnyMtok != null && price.outputCnyMtok != null &&
            (price.inputCnyMtok > 0 || price.outputCnyMtok > 0)) {
            const parts = ['输入 ' + yuan(price.inputCnyMtok), '补全 ' + yuan(price.outputCnyMtok)];
            if (price.cacheReadCnyMtok != null) {
                parts.push('缓存读取 ' + yuan(price.cacheReadCnyMtok));
            }
            if (price.cacheCreateCnyMtok != null) {
                parts.push('缓存创建 ' + yuan(price.cacheCreateCnyMtok));
            }
            if (price.imageInputCnyMtok != null) {
                parts.push('图片输入 ' + yuan(price.imageInputCnyMtok));
            }
            if (price.audioInputCnyMtok != null) {
                parts.push('音频输入 ' + yuan(price.audioInputCnyMtok));
            }
            if (price.audioOutputCnyMtok != null) {
                parts.push('音频补全 ' + yuan(price.audioOutputCnyMtok));
            }
            return parts;
        }
        return [];
    }

    function priceUnit(price) {
        return price && price.billingType === 'token' ? ' / 1M Tokens' : '';
    }

    function formatPrice(price) {
        const parts = priceParts(price);
        if (!parts.length) return '–' ;
        return parts.join(' · ') + priceUnit(price);
    }

    // What the row shows inline; the rest arrives on hover.
    function formatPriceSummary(price) {
        const parts = priceParts(price);
        if (!parts.length) return '';
        return parts.slice(0, 2).join(' · ') + priceUnit(price);
    }

    // OpenTu settings-dialog.tsx:4294-4477 – a collapsible group per model type,
    // whose header carries the label, the count and a 测试本组 action, and whose
    // rows show the vendor mark, the model id, the vendor label and the price.
    //
    // The collapsed state lives in `ApiConfigState.collapsedGroups`, so it is
    // rendered here rather than only toggled on click – otherwise every
    // re-render (a search keystroke, a re-filter) snapped the groups open
    // again.
    function modelTypeGroupsHtml(groups) {
        return MODEL_TYPE_ORDER.filter((cap) => groups[cap] && groups[cap].length).map((cap) => {
            const collapsed = !!ApiConfigState.collapsedGroups[cap];
            return '<div class="sd-model-type-group">' +
            '<div class="sd-model-type-header" data-sd-group-toggle="' + esc(cap) + '" ' +
            'role="button" tabindex="0" aria-expanded="' + (collapsed ? 'false' : 'true') + '">' +
            '<div class="sd-model-type-meta">' +
            '<span class="sd-model-type-toggle" data-sd-group-arrow="' + esc(cap) + '">' +
            (collapsed ? CHEVRON_RIGHT_ICON : CHEVRON_DOWN_ICON) + '</span>' +
            '<span class="sd-model-type-title">' + esc(MODEL_GROUP_LABELS[cap]) + '</span>' +
            '<span class="sd-model-type-count">' + groups[cap].length + '</span>' +
            '</div>' +
            '<button class="sd-model-group-test" data-sd-group-test="' + esc(cap) + '">测试本组</button>' +
            '</div>' +
            '<div class="sd-model-type-list" data-sd-group-list="' + esc(cap) + '"' +
            (collapsed ? ' hidden' : '') + '>' +
            groups[cap].map((model) => modelRowHtml(model, cap)).join('') +
            '</div></div>';
        }
        ).join('');
    }

    function modelRowHtml(model, cap) {
        const vendor = modelVendor(model.name);
        const palette = modelVendorPalette(vendor);
        const price = (ApiConfigState.pricingCache && ApiConfigState.pricingCache.prices || {})[model.name];
        const status = ApiConfigState.modelStatus ? ApiConfigState.modelStatus[model.name] : null;
        // OpenTu settings-dialog.tsx:592-606 (ModelPriceLabel) renders the
        // two-part summary inline and the full breakdown on hover, and
        // :608-628 (ModelIdWithDesc) hovers the id to reveal the upstream
        // description. A model the selected group cannot bill has no price
        // entry at all, so nothing is rendered – same as OpenTu.
        const summary = formatPriceSummary(price);
        const detail = formatPrice(price);
        const description = price && price.description;
        return '<div class="sd-model-type-item" data-sd-model="' + esc(model.name) + '"' +
            ' style="--model-brand-accent:' + esc(palette.accent) +
            ';--model-brand-surface:' + esc(palette.surface) +
            ';--model-brand-border:' + esc(palette.border) + '">' +
            '<span class="sd-model-type-item-logo">' + modelVendorMark(vendor, 16) + '</span>' +
            '<div class="sd-model-type-item-copy">' +
            '<span class="sd-model-type-item-id' + (description ? ' sd-model-type-item-id--has-desc' : '') +
            '" title="' + esc(description || model.name) + '">' + esc(model.name) + '</span>' +
            '<span class="sd-model-type-item-vendor">' + esc(modelVendorLabel(vendor)) + '</span>' +
            (summary
                ? '<span class="sd-model-price" data-sd-price-detail="' + esc(detail) + '">' +
                  esc(summary) + '</span>'
                : '') +
            '</div>' +
            '<div class="sd-model-type-item-btns">' +
            (status
                ? '<span class="sd-model-tip-trigger"><span class="sd-model-status sd-model-status--' +
                (status === 'completed' ? 'ok' : 'fail') + '"></span></span>'
                : '') +
            '<button class="sd-model-icon-btn sd-model-icon-btn--test" data-sd-model-test="' +
            esc(model.name) + '" title="测试">' + FLASK_ICON + '</button>' +
            '<button class="sd-model-icon-btn sd-model-icon-btn--delete" data-sd-model-del="' +
            esc(model.name) + '" title="移除此模型 >' + TRASH_ICON + '</button>' +
            '</div>' +
            '</div>';
    }

    // ── Model grouping / vendor branding ─────────────────────────────────
//
// OpenTu `ModelVendorBrand` + `DISCOVERY_VENDOR_ORDER`: each discovered model
// carries a `vendor` key that drives the row logo, the accent colour and the
// label under the model id. Magpie has no per-model vendor field on the
// server, so we derive it from the model id with the same keyword order.

const VENDOR_KEYWORDS = [
    { key: 'openai', label: 'OpenAI', mark: 'O', tokens: ['gpt-', 'gpt4', 'gpt-4', 'dall-e', 'dalle', 'o1', 'o3', 'sora', 'gpt-image', 'chatgpt'] },
    { key: 'anthropic', label: 'Anthropic', mark: 'A', tokens: ['claude', 'sonnet', 'opus', 'haiku'] },
    { key: 'google', label: 'Google', mark: 'G', tokens: ['gemini', 'imagen', 'veo', 'nano-banana', 'gemma'] },
    { key: 'deepseek', label: 'DeepSeek', mark: 'D', tokens: ['deepseek'] },
    { key: 'xai', label: 'xAI', mark: 'X', tokens: ['grok'] },
    { key: 'midjourney', label: 'Midjourney', mark: 'M', tokens: ['midjourney'] },
    { key: 'stability', label: 'Stability AI', mark: 'S', tokens: ['stable-diffusion', 'sdxl', 'stability'] },
    { key: 'black-forest-labs', label: 'Black Forest Labs', mark: 'B', tokens: ['flux'] },
    { key: 'ideogram', label: 'Ideogram', mark: 'I', tokens: ['ideogram'] },
    { key: 'recraft', label: 'Recraft', mark: 'R', tokens: ['recraft'] },
    { key: 'runway', label: 'Runway', mark: 'R', tokens: ['runway'] },
    { key: 'kling', label: 'Kling', mark: 'K', tokens: ['kling'] },
    { key: 'minimax', label: 'MiniMax', mark: 'M', tokens: ['minimax', 'hailuo'] },
    { key: 'wan', label: '通义万相', mark: '个' , tokens: ['wan2', 'wan-2', 'wanx'] },
    { key: 'luma', label: 'Luma', mark: 'L', tokens: ['luma', 'dream-machine'] },
    { key: 'pika', label: 'Pika', mark: 'P', tokens: ['pika'] },
    { key: 'moonshot', label: 'Moonshot', mark: 'M', tokens: ['kimi', 'moonshot'] },
    { key: 'zhipu', label: '智谱', mark: '景', tokens: ['glm', 'zhipu', 'cogview'] },
    { key: 'qwen', label: '通义千问', mark: '卡*', tokens: ['qwen', 'tongyi', 'wanx-v2'] },
    { key: 'mistral', label: 'Mistral', mark: 'M', tokens: ['mistral'] },
    { key: 'meta', label: 'Meta', mark: 'M', tokens: ['llama'] },
    { key: 'cohere', label: 'Cohere', mark: 'C', tokens: ['command-r', 'cohere'] },
    { key: 'bytedance', label: '字节跳动', mark: '字' , tokens: ['seedream', 'doubao'] },
    { key: 'baidu', label: '百度', mark: '白*', tokens: ['ernie', 'wenxin'] },
];

// OpenTu `MODEL_VENDOR_BRANDS` (shared/ModelVendorBrand.tsx:38-183) is the single
// source of truth for vendor colours – `getModelVendorPalette` (tsx:569-571)
// returns that record verbatim, and both the provider model list
// (settings-dialog.tsx:2627) and the discovery dialog (model-discovery-dialog.tsx:280)
// read from it. Magpie previously hashed vendor keys into 6 colours, which made
// the same vendor render blue in the model list and `#10a37f` in discovery.
//
// `model-vendor-brand.js` is a 1:1 port of that table (plus the real per-brand
// SVG marks). Read it from there so the palettes, labels, aliases and marks
// stay in lockstep with the 获取模型 dialog and with OpenTu itself.
const BRAND = window.MagpieModelVendorBrand || null;

// Magpie's keyword-derived vendor keys are richer than OpenTu's `ModelVendor`
// enum (Magpie also tracks luma / moonshot / cohere / baidu / wan / ideogram /
// recraft / stability, which OpenTu lumps into OTHER), so fold the extras onto
// the nearest OpenTu brand and keep ONE colour table for both dialogs.
const VENDOR_BRAND_ALIASES = BRAND
    ? BRAND.VENDOR_BRAND_ALIASES
    : {
    stability: 'black-forest-labs',
    wan: 'qwen',
    moonshot: 'other',
    cohere: 'other',
    baidu: 'other',
    luma: 'other',
    ideogram: 'other',
    recraft: 'other',
};

function modelVendorPalette(key) {
    if (BRAND) return BRAND.getModelVendorPalette(key);
    const raw = String(key || 'other');
    const brand = VENDOR_BRAND_ALIASES[raw] || 'other';
    return { label: 'Other', accent: '#475569', surface: '#f8fafc', border: 'rgba(71, 85, 105, 0.14)' };
}

function modelVendor(modelName) {
    const value = String(modelName || '').toLowerCase();
    for (const entry of VENDOR_KEYWORDS) {
        if (entry.tokens.some((token) => value.includes(token))) return entry.key;
    }
    return 'other';
}

function modelVendorLabel(key) {
    if (BRAND) return BRAND.getDiscoveryVendorLabel(key);
    const found = VENDOR_KEYWORDS.find((entry) => entry.key === key);
    return found ? found.label : '其他';
}

// The real per-vendor brand mark (OpenTu `ModelVendorMark`). Falls back to the
// tinted initial when `model-vendor-brand.js` is unavailable.
function modelVendorMark(key, size) {
    if (BRAND) return BRAND.modelVendorMarkSvg(key, size || 16);
    const found = VENDOR_KEYWORDS.find((entry) => entry.key === key);
    return found ? found.mark : '?';
}

function groupModelsByType(models) {
    const groups = {};
    (models || []).forEach((model) => {
        const cap = model.capability || guessCapability(model.name);
        if (!groups[cap]) groups[cap] = [];
        groups[cap].push(model);
    });
    return groups;
}

// OpenTu `groupModelsByProvider` (utils/model-grouping.ts:88-199), trimmed to
// what Magpie has: models carry an `opt.value` of "<providerId>::<modelName>"
// rather than a `sourceProfileId`, so the provider is decoded off the value.
// Produces provider ← vendor ← model, the 3-column panel ModelDropdown renders.
const VENDOR_DISPLAY_ORDER = BRAND && BRAND.DISCOVERY_VENDOR_ORDER
    ? BRAND.DISCOVERY_VENDOR_ORDER
    : VENDOR_KEYWORDS.map((entry) => entry.key);
const VENDOR_PRIORITY = new Map(VENDOR_DISPLAY_ORDER.map((key, index) => [key, index]));

// Magpie tracks more vendor keys than OpenTu's ModelVendor enum (stability, wan,
// moonshot – , and `model-vendor-brand.js` aliases the extras onto nearest-brand
// keys. Fold BEFORE grouping: otherwise "Flux" (flux-*) and "stability" (sdxl)
// render as two identically-labelled tabs. OpenTu groups on ModelVendor, so
// collapsing here is what keeps the middle column unique.
function vendorGroupKey(vendor) {
    return (BRAND && BRAND.vendorKeyOf) ? BRAND.vendorKeyOf(vendor) : vendor;
}

    // A supplier is only runnable when it is enabled AND has both an API
    // address and a key. OpenTu `hasRunnableProviderConfig`
    // (utils/model-grouping.ts:52-59) plus `provider_ready` on the server
    // (api_config.py:1508). The seeded 「默认渠道」 has a base URL and
    // preloaded models but NO key, so without this gate its models appeared in
    // the composer's picker and the channel itself took the first provider
    // column even though nothing could actually be generated.
    function isProviderConfigured(provider) {
        if (!provider || provider.enabled === false) return false;
        if (!String(provider.baseUrl || '').trim()) return false;
        return providerHasKey(provider);
    }

    // The provider that owns the 「默认」 tag and must sit at the top of the
    // provider column when it is configured.
    //
    // OpenTu `groupModelsByProvider` (utils/model-grouping.ts:62-75, :186-196)
    // resolves it in two steps:
    //
    //   getManagedDefaultProviderId() – the `tuzi-managed-*` profile whose
    //     pricing group is 'default' AND which is actually runnable
    //     (enabled + a base URL + a key);
    //   normalizeProviderId()          – a model with no source profile falls
    //     into that managed default, or else into DEFAULT_PROVIDER_ID.
    //
    // The groups are then sorted with the default FIRST and the rest by name
    // (model-grouping.ts:187-196). Magpie only did the name sort, so the
    // 「默认」 supplier could end up anywhere in the column – and the model
    // picker opened on an arbitrary vendor instead of the default one.
    //
    // Magpie's default channel is the seeded `default` profile (the one that
    // carries the 「默认」 tag in the sidebar). When it has no key it cannot
    // claim the top slot – fall back to the first runnable profile instead.
    function defaultProviderIdFor(providerProfiles) {
        const profiles = providerProfiles || [];
        const managed = profiles.find((profile) => {
            if (!String(profile.id || '').startsWith('tuzi-managed-')) return false;
            if (profile.pricingGroup !== 'default') return false;
            return isProviderConfigured(profile);
        });
        if (managed) return managed.id;
        if (isProviderConfigured(findProvider(DEFAULT_PROVIDER_ID))) return DEFAULT_PROVIDER_ID;
        const firstRunnable = profiles
            .filter(isProviderConfigured)
            .sort((a, b) => String(a.name || a.id || '').localeCompare(String(b.name || b.id || '')))[0];
        return firstRunnable ? firstRunnable.id : DEFAULT_PROVIDER_ID;
    }

    function groupModelsByProvider(options, providerProfiles) {
        const profileMap = new Map((providerProfiles || []).map((p) => [p.id, p]));
        const buckets = new Map();

        // The default provider is resolved BEFORE the bucketing, because a
        // model whose channel decodes to nothing (a model without a channel
        // prefix) belongs to it – OpenTu `normalizeProviderId`
        // (model-grouping.ts:77-84).
        const defaultProviderId = defaultProviderIdFor(providerProfiles);

        (options || []).forEach((opt) => {
            const decoded = decodeChannelModel(opt.value);
            const providerId = decoded ? decoded.channelId : defaultProviderId;
            if (!buckets.has(providerId)) buckets.set(providerId, []);
            buckets.get(providerId).push(opt);
        });

    const groups = [];
    buckets.forEach((bucket, providerId) => {
        const profile = profileMap.get(providerId) || null;
        // A bucket whose profile is stopped or unconfigured is dropped from
        // the provider columns. The models are filtered out upstream
        // (`allSelectableModels`), so this only matters for a bucket whose
        // profile object is missing or stale.
        if (profile && !isProviderConfigured(profile)) return;
        const vendorMap = new Map();
        bucket.forEach((opt) => {
            const vendor = vendorGroupKey(modelVendor(modelOptionName(opt.value)));
            if (!vendorMap.has(vendor)) vendorMap.set(vendor, []);
            vendorMap.get(vendor).push(opt);
        });

        const vendorCategories = Array.from(vendorMap.entries())
            .sort((a, b) => (VENDOR_PRIORITY.get(a[0]) ?? 999) - (VENDOR_PRIORITY.get(b[0]) ?? 999))
            .map(([vendor, vendorModels]) => ({
                vendor: vendor,
                label: modelVendorLabel(vendor),
                models: vendorModels,
            }));

        groups.push({
            providerId: providerId,
            providerName: (profile && profile.name) || providerId,
            providerIconUrl: (profile && profile.iconUrl) || '',
            vendorCategories: vendorCategories,
            totalCount: bucket.length,
        });
    });

    // A configured provider with no models still deserves a column, otherwise
    // "add a model" has nowhere to live. Mirrors model-grouping.ts:162-185.
    (providerProfiles || []).forEach((profile) => {
        if (buckets.has(profile.id)) return;
        // An unconfigured supplier gets no column either – same rule as the
        // bucket above (hasRunnableProviderConfig / provider_ready).
        if (!isProviderConfigured(profile)) return;
        groups.push({
            providerId: profile.id,
            providerName: profile.name || profile.id,
            providerIconUrl: profile.iconUrl || '',
            vendorCategories: [],
            totalCount: 0,
        });
    });

    // The default provider goes FIRST, the rest by name.
    //
    // OpenTu model-grouping.ts:187-196:
    //
    //   groups.sort((a, b) => {
    //     if (a.providerId === defaultProviderId) return -1;
    //     if (b.providerId === defaultProviderId) return 1;
    //     return a.providerName.localeCompare(b.providerName);
    //   });
    //
    // Without this the 「默认。 supplier sat wherever its name happened to
    // sort, so the model picker opened on an arbitrary vendor instead of the
    // default one – and the 「默认。 tag in the sidebar pointed at a column
    // the user had to hunt for.
    groups.sort((a, b) => {
        if (a.providerId === defaultProviderId) return -1;
        if (b.providerId === defaultProviderId) return 1;
        return a.providerName.localeCompare(b.providerName);
    });
    return groups;
}

const CHEVRON_DOWN_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="m6 9 6 6 6-6"/></svg>';

// The search glyph and the tick of the three-column model board. They are
// module-level so the preset route card can use them without depending on the
// scoping of the dialog's local icon set.
const ROUTE_PANEL_SEARCH_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/></svg>';

const ROUTE_PANEL_CHECK_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
    'stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="m5 13 4 4L19 7"/></svg>';

const CHEVRON_RIGHT_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="m9 6 6 6-6 6"/></svg>';

// OpenTu's compact back button uses a ChevronLeft glyph (settings-dialog.tsx:2065).
const CHEVRON_LEFT_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="m15 6-6 6 6 6"/></svg>';

    // OpenTu renderProviderModelSummary (settings-dialog.tsx:2470-2768).
    // `canManageModels` (tsx:747) is the single gate behind both the 获取模型
    // button and the search toolbar. The three empty states below are mutually
    // exclusive and evaluated in this order (tsx:2509-2515, 2751-2768).
    function renderModelsSection(provider) {
        const models = provider.models || [];
        const canManageModels = providerHasKey(provider);
        // The search toolbar and the custom-model form are both authoring
        // affordances for a model list that only exists once a key has been
        // used to fetch it. Without a key there is nothing to search and
        // nothing to add to, so both stay hidden.
        const showSearchToolbar = canManageModels;
        const showCustomModelPanel = canManageModels;

        const bodyHtml = modelResultsHtml(provider);

        // The badges count a model list the supplier never reported while no key
        // is set, so they are suppressed alongside the list itself.
        const modelMetaHtml = modelCountMetaHtml(provider);

        return '<div class="sd-section">' +
            '<div class="sd-section-header"><div>' +
            '<h3 class="sd-section-title">模型</h3>' +
            modelMetaHtml +
            '</div></div>' +
            (showSearchToolbar
                ? '<div class="sd-model-toolbar">' +
                  '<label class="sd-model-search' + (models.length ? '' : ' sd-model-search--disabled') + '">' +
                  SEARCH_ICON +
                  '<input class="sd-model-search-input" id="sdModelSearch" type="text" placeholder="' +
                  (canManageModels ? '搜索模型 ID、名称或品牌' : '获取模型后可搜索') + '"' +
                  (models.length ? '' : ' disabled') + '>' +
                  '<button type="button" class="sd-model-search-clear" id="sdModelSearchClear" ' +
                  'aria-label="清空搜索" hidden>' + CLOSE_ICON + '</button>' +
                  '</label>' +
                  '</div>'
                : '') +
            (showCustomModelPanel ? customModelPanelHtml() : '') +
            '<div id="sdModelResults">' + bodyHtml +
            '</div>' +
            '</div>';
    }

    const SEARCH_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/></svg>';

    const CLOSE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M18 6 6 18M6 6l12 12"/></svg>';

    const PLUS_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M12 5v14M5 12h14"/></svg>';

    const FLASK_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M9 3h6M10 3v6.5L4.6 18a2 2 0 0 0 1.7 3h11.4a2 2 0 0 0 1.7-3L14 9.5V3"/>' +
        '<path d="M7.5 14h9"/></svg>';

    const TRASH_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>';

    // lucide `Copy` at 14px – the provider context menu's 克隆 affordance
    // (settings-dialog.tsx:1291-1296).
    const COPY_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<rect x="9" y="9" width="12" height="12" rx="2"/>' +
        '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

    // lucide `AlertTriangle` at 16px – the model-area error empty state
    // (settings-dialog.tsx:2753-2760).
    const ALERT_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z"/>' +
        '<path d="M12 9v4M12 17h.01"/></svg>';

    // OpenTu settings-dialog.tsx:3931-4290 – an always-visible inline panel
    // that adds a model by hand. Besides the model id / type / label /
    // description, it offers a 调用方式 (the interface the model is called
    // through) and, for the 自定义 HTTP API preset, a collapsible
    // 「自定义接口配置」 section that describes the request in full.
    //
    // The form is laid out as three labelled rows rather than one grid:
    // 模型 ID · 接口配置 · 展示信息 – see `.sd-custom-model-section`.
    function customModelPanelHtml() {
        const type = ApiConfigState.customModelType || 'image';
        const presetKey = ApiConfigState.customModelInterfacePreset || 'custom-http';
        const preset = CUSTOM_MODEL_INTERFACE_PRESETS[presetKey] || CUSTOM_MODEL_INTERFACE_PRESETS['custom-http'];
        const isCustomHttp = presetKey === 'custom-http';
        const draft = currentCustomHttpDraft();

        const options = customModelPresetOptions(type).map((key) =>
            '<option value="' + esc(key) + '"' + (key === presetKey ? ' selected' : '') + '>' +
            esc(CUSTOM_MODEL_INTERFACE_PRESETS[key].label) + '</option>'
        ).join('');

        const note = esc(preset.description) + (isCustomHttp
            ? ' 提示词、参考图、尺寸和时长仍在原生成面板填写，这里只配置调用方法。' 
            : ' 模型 ID 必须填写供应商接口实际接受的值；提示词、参考图、尺寸等仍在原生成面板填写「' );

        return '<div class="sd-custom-model-panel">' +
            // ── 第一行：模型 ID · 模型类型 · 调用方式 ─────────────────
            '<div class="sd-custom-model-row sd-custom-model-row--primary">' +
            '<label class="sd-field sd-field--column sd-field--id">' +
            '<span class="sd-label sd-label--stacked">模型 ID</span>' +
            '<input class="sd-input" id="sdCustomModelId" type="text" placeholder="gpt-image-2">' +
            '</label>' +
            '<label class="sd-field sd-field--column sd-field--type">' +
            '<span class="sd-label sd-label--stacked">模型类型</span>' +
            '<select class="sd-select" id="sdCustomModelType">' +
            MODEL_TYPE_ORDER.map((value) =>
                '<option value="' + esc(value) + '"' + (value === type ? ' selected' : '') + '>' +
                esc(MODEL_GROUP_LABELS[value]) + '</option>'
            ).join('') +
            '</select>' +
            '</label>' +
            '<label class="sd-field sd-field--column sd-field--preset">' +
            '<span class="sd-label sd-label--stacked">调用方式</span>' +
            '<select class="sd-select" id="sdCustomModelPreset">' + options + '</select>' +
            '</label>' +
            '</div>' +
            // The 「自定义接口配置」 disclosure expands the 调用方式 that
            // sits in the first row, so it opens right below that row.
            (isCustomHttp ? customHttpAdvancedHtml(draft, type) : '') +
            // ── 第二行：显示名称 · 描述 · 添加自定义模型 ──────────────
            '<div class="sd-custom-model-row sd-custom-model-row--display">' +
            '<label class="sd-field sd-field--column">' +
            '<span class="sd-label sd-label--stacked">显示名称</span>' +
            '<input class="sd-input" id="sdCustomModelLabel" type="text" placeholder="可选 >' +
            '</label>' +
            '<label class="sd-field sd-field--column">' +
            '<span class="sd-label sd-label--stacked">描述</span>' +
            '<input class="sd-input" id="sdCustomModelDesc" type="text" placeholder="可选 >' +
            '</label>' +
            '<div class="sd-custom-model-row-actions">' +
            '<button class="sd-button sd-custom-model-submit" id="sdAddModel">' +
            PLUS_ICON + '<span>添加自定义模型</span></button>' +
            '</div>' +
            '</div>' +
            '<div class="sd-custom-model-note">' + note + '</div>' +
            '<div class="sd-custom-model-error" id="sdCustomModelError" hidden></div>' +
            '</div>';
    }

    // The 「自定义接口配置」 collapsible section. Its body is only rendered
    // while it is expanded, mirroring OpenTu (settings-dialog.tsx:3999-4249).
    function customHttpAdvancedHtml(draft, type) {
        const open = !!ApiConfigState.customHttpAdvancedOpen;
        const bodyType = draft.bodyType || 'json';
        const pollPath = String(draft.pollPath || '').trim();

        let body = '<div class="sd-custom-model-advanced">' +
            '<label class="sd-field sd-field--column sd-field--full">' +
            '<span class="sd-label sd-label--stacked">请求地址</span>' +
            '<input class="sd-input" id="sdCustomHttpSubmitPath" type="text" value="' +
            esc(draft.submitPath) + '" placeholder="/images/generations 或完数 https:// 地址">' +
            '</label>' +
            '<label class="sd-field sd-field--column">' +
            '<span class="sd-label sd-label--stacked">Method</span>' +
            '<select class="sd-select" id="sdCustomHttpMethod">' +
            ['POST', 'GET', 'PUT', 'PATCH', 'DELETE'].map((method) =>
                '<option value="' + method + '"' + (method === draft.method ? ' selected' : '') + '>' +
                method + '</option>'
            ).join('') +
            '</select>' +
            '</label>' +
            '<label class="sd-field sd-field--column">' +
            '<span class="sd-label sd-label--stacked">请求体类型</span>' +
            '<select class="sd-select" id="sdCustomHttpBodyType">' +
            [['json', 'JSON'], ['form-data', 'FormData'], ['raw', 'Raw Text'], ['none', '无请求体']]
                .map(([value, label]) =>
                    '<option value="' + value + '"' + (value === bodyType ? ' selected' : '') + '>' +
                    label + '</option>'
                ).join('') +
            '</select>' +
            '</label>';

        if (bodyType === 'json' || bodyType === 'raw') {
            body += '<label class="sd-field sd-field--column sd-field--full">' +
                '<span class="sd-label sd-label--stacked">请求体模板</span>' +
                '<textarea class="sd-textarea sd-textarea--code" id="sdCustomHttpBodyTemplate">' +
                esc(draft.bodyTemplate) + '</textarea>' +
                '</label>';
        }
        if (bodyType === 'form-data') {
            body += '<label class="sd-field sd-field--column sd-field--full">' +
                '<span class="sd-label sd-label--stacked">FormData 字段</span>' +
                '<textarea class="sd-textarea sd-textarea--code" id="sdCustomHttpFormFields">' +
                esc(draft.formFieldsTemplate) + '</textarea>' +
                '</label>';
        }

        body += '<div class="sd-custom-model-template-tip sd-field--full">' +
            '可用变量：{{model}}、{{prompt}}、{{messages}}、{{image}}、{{images}}、'  +
            '{{size}}、{{duration}}、{{params.xxx}}。参考图上传请使用 FormData 的 ' +
            '<code>file</code> 或 <code>file-list</code>。'  +
            '</div>' +
            '<label class="sd-field sd-field--column sd-field--full">' +
            '<span class="sd-label sd-label--stacked">额外请求头 JSON</span>' +
            '<textarea class="sd-textarea sd-textarea--code sd-textarea--compact" id="sdCustomHttpHeaders" ' +
            'placeholder=\'{"X-Custom-Header":"value"}\'>' + esc(draft.headersTemplate) + '</textarea>' +
            '</label>' +
            '<label class="sd-field sd-field--column sd-field--full">' +
            '<span class="sd-label sd-label--stacked">' +
            esc(customHttpResponsePathLabel(type)) + '</span>' +
            '<input class="sd-input" id="sdCustomHttpResponsePath" type="text" value="' +
            esc(draft.responsePath) + '" placeholder="data.*.url">' +
            '</label>' +
            '<label class="sd-field sd-field--column sd-field--full">' +
            '<span class="sd-label sd-label--stacked">轮询地址（可选）</span>' +
            '<input class="sd-input" id="sdCustomHttpPollPath" type="text" value="' +
            esc(draft.pollPath) + '" placeholder="/tasks/{{taskId}}">' +
            '</label>';

        if (pollPath) {
            body += '<label class="sd-field sd-field--column">' +
                '<span class="sd-label sd-label--stacked">任务 ID 字段</span>' +
                '<input class="sd-input" id="sdCustomHttpTaskIdPath" type="text" value="' +
                esc(draft.taskIdPath) + '">' +
                '</label>' +
                '<label class="sd-field sd-field--column">' +
                '<span class="sd-label sd-label--stacked">状态字段</span>' +
                '<input class="sd-input" id="sdCustomHttpStatusPath" type="text" value="' +
                esc(draft.statusPath) + '">' +
                '</label>' +
                '<label class="sd-field sd-field--column">' +
                '<span class="sd-label sd-label--stacked">轮询结果字段</span>' +
                '<input class="sd-input" id="sdCustomHttpPollResultPath" type="text" value="' +
                esc(draft.pollResultPath) + '">' +
                '</label>' +
                '<label class="sd-field sd-field--column">' +
                '<span class="sd-label sd-label--stacked">错误字段</span>' +
                '<input class="sd-input" id="sdCustomHttpErrorPath" type="text" value="' +
                esc(draft.errorPath) + '">' +
                '</label>';
        }

        body += '</div>';

        // The disclosure sits inside the 接口配置 section, so it is a plain
        // block rather than a full-width cell of the model grid.
        return '<button type="button" class="sd-custom-model-advanced-toggle" ' +
            'id="sdCustomHttpAdvancedToggle" aria-expanded="' + (open ? 'true' : 'false') + '">' +
            (open ? CHEVRON_DOWN_ICON : CHEVRON_RIGHT_ICON) +
            '<span>自定义接口配置</span>' +
            '<span class="sd-custom-model-advanced-state">' + (open ? '已展开' : '已收起') + '</span>' +
            '</button>' + (open ? body : '');
    }

    // The draft of the 自定义接口配置 form, falling back to the per-type
    // defaults for the fields the user has not touched.
    function currentCustomHttpDraft() {
        const type = ApiConfigState.customModelType || 'image';
        const defaults = CUSTOM_HTTP_DEFAULTS[type] || CUSTOM_HTTP_DEFAULTS.image;
        // A draft that belongs to another model type would carry the wrong
        // defaults (e.g. a chat body template for an image model), so it is
        // replaced whenever the type does not match.
        if (ApiConfigState.customHttpDraftType !== type) {
            return Object.assign({}, defaults);
        }
        return Object.assign({}, defaults, ApiConfigState.customHttpDraft || {});
    }

    // Repaints only the UI that `canManageModels` gates, in place. Used while
    // the user types an API key: a full `renderProviderDetail` would destroy
    // the focused input, so everything here must be a targeted DOM mutation.
    function refreshKeyGatedUi(provider) {
        const canManageModels = providerHasKey(provider);

        const fetchBtn = el('sdFetchModels');
        if (fetchBtn) fetchBtn.disabled = !canManageModels;

        // The search toolbar and the custom-model panel live in the *model*
        // section, not next to the secret input – anchor off `sdModelResults`
        // (which is inside that section) rather than off the button, whose
        // `closest('.sd-section')` is the 基础配置 block it belongs to.
        const results = el('sdModelResults');
        if (!results) return;
        const section = results.closest('.sd-section');
        if (!section) return;

        // `insertAdjacentHTML` (not `insertBefore`) – these builders return
        // HTML strings, and `insertBefore` only accepts a Node.
        // Order matters: toolbar, then custom panel, then results.
        const toolbar = section.querySelector('.sd-model-toolbar');
        if (canManageModels && !toolbar) {
            results.insertAdjacentHTML('beforebegin', modelSearchToolbarHtml(provider));
        } else if (!canManageModels && toolbar) {
            toolbar.remove();
        }

        const customPanel = section.querySelector('.sd-custom-model-panel');
        if (canManageModels && !customPanel) {
            results.insertAdjacentHTML('beforebegin', customModelPanelHtml());
        } else if (!canManageModels && customPanel) {
            customPanel.remove();
        }

        // The empty state / grouped list and the badge row both depend on the
        // same flag. Re-render the results in place and re-bind the model rows.
        results.innerHTML = modelResultsHtml(provider);

        const header = section.querySelector('.sd-section-header > div');
        if (header) {
            const existingMeta = header.querySelector('.sd-inline-meta');
            const nextMeta = modelCountMetaHtml(provider);
            if (nextMeta && !existingMeta) {
                header.insertAdjacentHTML('beforeend', nextMeta);
            } else if (!nextMeta && existingMeta) {
                existingMeta.remove();
            }
        }

        // Newly injected controls need their handlers wired. `addEventListener`
        // on a fresh element is idempotent here – the controls we just created
        // have no listeners yet – so re-running the panel binder is safe and
        // keeps one code path for "wire the model controls".
        if (canManageModels) bindModelSearchAndCustomPanel(provider, section);
    }

    // Wires only the two controls `refreshKeyGatedUi` can inject. Both are
    // created fresh each time, so there is no double-binding risk.
    function bindModelSearchAndCustomPanel(provider, section) {
        const searchInput = section.querySelector('#sdModelSearch');
        const searchClear = section.querySelector('#sdModelSearchClear');
        if (searchInput) {
            searchInput.addEventListener('input', () => {
                filterModels(section, provider, searchInput.value.trim());
                if (searchClear) searchClear.hidden = !searchInput.value;
            });
        }
        if (searchClear) {
            searchClear.addEventListener('click', () => {
                if (!searchInput) return;
                searchInput.value = '';
                searchClear.hidden = true;
                filterModels(section, provider, '');
            });
        }

        const addModelBtn = section.querySelector('#sdAddModel');
        if (addModelBtn) {
            addModelBtn.addEventListener('click', () => addCustomModel(provider, section));
        }
    }

    // The model search toolbar, extracted from `renderModelsSection` so the
    // initial render and the in-place repaint stay identical.
    function modelSearchToolbarHtml(provider) {
        const count = (provider && provider.models || []).length;
        return '<div class="sd-model-toolbar">' +
            '<label class="sd-model-search' + (count ? '' : ' sd-model-search--disabled') + '">' +
            SEARCH_ICON +
            '<input class="sd-model-search-input" id="sdModelSearch" type="text" placeholder="搜索模型 ID、名称或品牌"' +
            (count ? '' : ' disabled') + '>' +
            '<button type="button" class="sd-model-search-clear" id="sdModelSearchClear" ' +
            'aria-label="清空搜索" hidden>' + CLOSE_ICON + '</button>' +
            '</label>' +
            '</div>';
    }

    // The model section body and its badge row, extracted from
    // `renderModelsSection` so both the full render and the in-place key
    // repaint share one definition.
    function modelResultsHtml(provider) {
        const models = provider.models || [];
        const canManageModels = providerHasKey(provider);
        if (!canManageModels) {
            return ApiConfigState.modelFetchError
                ? '<div class="sd-model-empty sd-model-empty--error">' + ALERT_ICON +
                  '<span>' + esc(ApiConfigState.modelFetchError) + '</span></div>'
                : '<div class="sd-model-empty">填写 API Key 后即可获取模型，获取完成后可在这里检索和浏览。</div>';
        }
        const groups = groupModelsByType(models);
        const typeGroups = modelTypeGroupsHtml(groups);
        if (typeGroups) return typeGroups;
        if (models.length > 0) {
            return '<div class="sd-model-empty">没有匹配的模型，试试搜索品牌名或更完整的模型 ID。</div>';
        }
        if (ApiConfigState.modelFetchError) {
            return '<div class="sd-model-empty sd-model-empty--error">' + ALERT_ICON +
                '<span>' + esc(ApiConfigState.modelFetchError) + '</span></div>';
        }
        return '<div class="sd-model-empty">填写 API Key 后即可获取模型，获取完成后可在这里检索和浏览。</div>';
    }

    // The badge row next to the 模型 section title. Hidden while the supplier
    // has no key, because the counts describe a list it never reported.
    function modelCountMetaHtml(provider) {
        if (!providerHasKey(provider)) return '';
        const models = provider.models || [];
        const groups = groupModelsByType(models);
        return '<div class="sd-inline-meta">' +
            '<span>已添加 ' + models.length + ' 个</span>' +
            '<span>图 ' + (groups.image || []).length + '</span>' +
            '<span>视 ' + (groups.video || []).length + '</span>' +
            '<span>音 ' + (groups.audio || []).length + '</span>' +
            '<span>文 ' + (groups.text || []).length + '</span>' +
            '</div>';
    }

    // Repaints every label derived from the supplier's name – the panel header,
// the hero avatar and the sidebar row – without re-rendering the panel, which
// would destroy the input the user is typing into.
    function paintProviderName(provider, host) {
        const label = provider.name || '未命名供应商';
        const initial = esc(initialOf(provider.name));

        const heroName = el('sdHeroName');
        if (heroName) heroName.textContent = label;

        const heroAvatar = host ? host.querySelector('.sd-provider-avatar--large') : null;
        if (heroAvatar) heroAvatar.textContent = initial;

        document.querySelectorAll('[data-sd-provider]').forEach((row) => {
            if (row.dataset.sdProvider !== provider.id) return;
            const name = row.querySelector('.sd-provider-name');
            if (name) {
                name.textContent = label;
                name.title = provider.name || '';
            }
            const avatar = row.querySelector('.sd-provider-avatar-text');
            if (avatar) avatar.textContent = initial;
        });

        // The avatar colour is a hash of id + type + name, so a rename can
        // change the tone. Only the class changes – the element stays put.
        const tone = avatarTone(provider);
        if (heroAvatar) {
            AVATAR_TONES.forEach((t) => heroAvatar.classList.remove('sd-provider-avatar--' + t));
            heroAvatar.classList.add('sd-provider-avatar--' + tone);
        }
        document.querySelectorAll('[data-sd-provider="' + provider.id + '"] .sd-provider-avatar').forEach((avatar) => {
            AVATAR_TONES.forEach((t) => avatar.classList.remove('sd-provider-avatar--' + t));
            avatar.classList.add('sd-provider-avatar--' + tone);
        });
    }

    // 「查看 API Key」– toggles the field between dots and plaintext.
    //
    // The list endpoint returns a mask, so the real secret is fetched once via
    // /api/providers/{id}/secret and cached in `loadedKeys`; `prefillSecret`
    // normally does that on panel open. This handler therefore only has to
    // swap `type` in the common case, and still falls back to a fetch when the
    // cache is cold (e.g. the key was set in another tab).
    function toggleSecretVisibility(provider, btn) {
        const input = el(btn.dataset.sdSecretToggle);
        if (!input) return;
        const revealed = input.type === 'text';

        if (revealed) {
            input.type = 'password';
            // The value stays put – it is the real key, just rendered as dots.
            input.dataset.sdRevealed = '';
            setSecretToggleState(btn, false);
            return;
        }

        const known = String(input.value || '').trim();
        if (known) {
            input.type = 'text';
            input.value = known;
            input.dataset.sdRevealed = '';
            setSecretToggleState(btn, true);
            return;
        }

        if (!provider.hasKey) {
            showConfigToast('该供应商还没有保存 API Key。' , 'error');
            return;
        }

        setSecretToggleState(btn, false, true);
        secretFetch('/api/providers/' + encodeURIComponent(provider.id) + '/secret')
            .then((res) => {
                const secret = String((res && res.apiKey) || '');
                if (!secret) {
                    showConfigToast('未能读取 API Key。' , 'error');
                    setSecretToggleState(btn, false);
                    return;
                }
                ApiConfigState.loadedKeys[provider.id] = secret;
                // Guard against a re-render swapping the provider out from
                // under the in-flight request.
                if (btn.dataset.sdSecretToggle !== input.id || !input.isConnected) return;
                input.type = 'text';
                input.value = secret;
                // Marked so the blur handler leaves the draft alone – this is
                // the stored key shown back to the user, not an edit.
                input.dataset.sdRevealed = '';
                setSecretToggleState(btn, true);
            })
            .catch((err) => {
                showConfigToast('读取 API Key 失败：'  + err.message, 'error');
                setSecretToggleState(btn, false);
            });
    }

    // Fills the key field with the real key so it renders as dots by default,
    // instead of showing an empty box with a masked placeholder.
    //
    // Runs after each provider-detail render: if the value is already there
    // (typed or previously fetched) it does nothing, otherwise it asks the
    // server once and caches the answer in `loadedKeys`.
    function prefillSecret(provider, host) {
        if (!provider || !provider.hasKey) return;
        const input = host ? host.querySelector('#sdPApiKey') : null;
        if (!input) return;
        if (String(input.value || '').trim()) return;
        const cached = String((ApiConfigState.loadedKeys || {})[provider.id] || '').trim();
        if (cached) {
            input.value = cached;
            input.dataset.sdRevealed = '';
            return;
        }
        // Don't stack duplicate requests while one is in flight.
        if ((ApiConfigState.secretFetches || {})[provider.id]) return;
        ApiConfigState.secretFetches = ApiConfigState.secretFetches || {};
        ApiConfigState.secretFetches[provider.id] = true;
        secretFetch('/api/providers/' + encodeURIComponent(provider.id) + '/secret')
            .then((res) => {
                const secret = String((res && res.apiKey) || '');
                if (!secret) return;
                ApiConfigState.loadedKeys[provider.id] = secret;
                // The panel may have been re-rendered or navigated away.
                if (!input.isConnected) return;
                if (String(input.value || '').trim()) return;
                input.value = secret;
                input.dataset.sdRevealed = '';
            })
            .catch(() => { /* stay masked – the placeholder still shows state */ })
            .finally(() => {
                delete ApiConfigState.secretFetches[provider.id];
            });
    }

    function setSecretToggleState(btn, revealed, loading) {
        if (loading) {
            btn.innerHTML = '<span class="sd-secret-toggle-spinner"></span>';
            btn.setAttribute('aria-label', '正在读取 API Key');
            btn.setAttribute('title', '正在读取 API Key');
            btn.disabled = true;
            return;
        }
        btn.disabled = false;
        btn.innerHTML = revealed ? EYE_OFF_ICON : EYE_ICON;
        const label = revealed ? '隐藏 API Key' : '查看 API Key';
        btn.setAttribute('aria-label', label);
        btn.setAttribute('title', label);
    }

    // ── Provider detail bindings ──────────────────────────────────────

    // OpenTu has no 协议/鉴权方式 picker: authType is inferred from
    // providerType (settings-dialog.tsx:952-956 ← always 'bearer'), and the
    // API-format switch only existed in the legacy channel editor drawer.
    // We still keep `apiFormat` on the payload so existing configs round-trip.
    function inferAuthTypeForProviderType() { return 'bearer'; }

    function bindProviderDetail(provider, host) {
        // OpenTu settings-dialog.tsx:1715-1724 `updateProfile` mutates the
        // draft immediately and derives every control from it, so there is no
        // explicit save step. We mirror that: every field writes straight to
        // the draft and schedules a debounced persist.
        const readForm = () => {
            const nameInput = el('sdPName');
            if (nameInput) provider.name = nameInput.value.trim();
            const typeSel = el('sdPType');
            if (typeSel) {
                const nextType = typeSel.value;
                if (nextType !== provider.providerType) {
                    // 换供应商类型 = 换协议。apiFormat 与（当地址还是默认
                    // 值时的）baseUrl 都要跟着走，否则选了 Claude 却按
                    // OpenAI 的格式和地址发请求。 
                    const merged = providerTypeChanged(provider, nextType);
                    provider.providerType = merged.providerType;
                    provider.apiFormat = merged.apiFormat;
                    provider.baseUrl = merged.baseUrl;
                    provider.authType = inferAuthTypeForProviderType();
                    // 地址变了要写回输入框，否则界面显示的还是旧地址。 
                    // The API 地址 field is `sdPBaseUrl` – `sdPApiUrl` does
                    // not exist, so the write never happened and the panel
                    // kept showing the old address.
                    const urlInput = el('sdPBaseUrl');
                    if (urlInput && provider.baseUrl) urlInput.value = provider.baseUrl;
                }
            }
            const compatSel = el('sdPImageCompat');
            if (compatSel) provider.imageApiCompatibility = compatSel.value;
            const asyncBox = el('sdPAsync');
            if (asyncBox) provider.preferAsyncImageEndpoint = !!asyncBox.checked;
            const iconInput = el('sdPIconUrl');
            if (iconInput) provider.iconUrl = iconInput.value.trim();
            const keyInput = el('sdPApiKey');
            if (keyInput && keyInput.dataset.sdRevealed === undefined) {
                // An emptied field means the user deleted the key. The input
                // is write-only, so the value the server handed us (the mask,
                // or the plaintext we fetched for display) is the only proof
                // that a key existed – `syncKeyState` compares against the
                // server's snapshot to decide between "keep" and "delete",
                // and `saveProvider` then sends the explicit empty string.
                //
                // A field showing a key fetched by 「查看 API Key、 is skipped
                // entirely – it is the stored secret on display, not an edit.
                syncKeyState(provider, keyInput.value);
            }
            const groupInput = el('sdPPricingGroup');
            if (groupInput) provider.pricingGroup = groupInput.value.trim();
            const cnyInput = el('sdPCny');
            if (cnyInput) provider.cnyPerUsd = parseFloat(cnyInput.value) || 0;
            const pricingInput = el('sdPPricingUrl');
            // The pricing URL is read BEFORE the API 地址 is applied, so that
            // `syncPricingUrlFromBase` can tell a hand-typed pricing URL from
            // the one we derived ourselves.
            if (pricingInput) provider.pricingUrl = pricingInput.value.trim();
            const baseUrlInput = el('sdPBaseUrl');
            if (baseUrlInput) {
                // OpenTu `persistDrafts` (settings-dialog.tsx:2798-2807) runs
                // `normalizeModelApiBaseUrl` over the API base URL before it
                // is stored: `/models` is peeled off, a missing `/v1` is
                // appended and a plain-HTTP tu-zi host is upgraded to HTTPS
                // (provider-base-url.ts:20-30).
                //
                // Magpie only does this for the `openai` protocol. Gemini
                // talks `/v1beta/models/...` and Anthropic talks
                // `/v1/messages`, so appending `/v1` to those would break
                // them – the two other flavours keep the address exactly as
                // the user typed it (trimmed).
                //
                // The address is NOT registered as an endpoint any more:
                // OpenTu keeps the API 地址 field and the endpoint panel
                // independent (typing an address does not create a row), so
                // the panel only ever changes through its own 、 、 button.
                const rawBaseUrl = baseUrlInput.value.trim();
                provider.baseUrl = provider.apiFormat === 'openai'
                    ? normalizeModelApiBaseUrl(rawBaseUrl, provider.apiFormat)
                    : rawBaseUrl;
                syncPricingUrlFromBase(provider, provider.baseUrl);
            }
            // The endpoint selection mode: 自动选择 / 手动. It is stored WITH
            // the channel (OpenTu keeps it in React state, settings-dialog
            // .tsx:1252), so the choice survives a reopen of the window.
            const autoBox = el('sdEndpointAuto');
            if (autoBox) {
                ApiConfigState.endpointSelectionMode = autoBox.checked ? 'auto' : 'manual';
                provider.endpointMode = ApiConfigState.endpointSelectionMode;
            } else {
                provider.endpointMode = normalizeEndpointMode(provider.endpointMode);
            }
            // The proxy mode: 自动 / 跟随系统 / 直连 / 继承全局. It decides
            // whether the system proxy variables are honoured, and it reaches
            // the download of the result picture too (the old code ignored the
            // channel proxy for the download, which is the 「图片生成成功但拉不回来。 
            // case).
            //
            // `inherit` is kept as-is on the provider – the server resolves
            // it against the global default, so the fallback follows the
            // global setting without the provider having to be rewritten.
            //
            // While the channel inherits, the dropdown shows the GLOBAL
            // value (that is the single-control design), so its value must
            // NOT be written back onto the channel – doing so would turn
            // 「继承全局设置」 into an explicit mode and silently break the
            // inheritance.
            const proxyModeSelect = el('sdPProxyMode');
            if (provider.proxyMode === PROXY_MODE_INHERIT) {
                provider.proxyMode = PROXY_MODE_INHERIT;
            } else if (proxyModeSelect) {
                provider.proxyMode = normalizeProxyMode(proxyModeSelect.value);
            } else {
                provider.proxyMode = normalizeProxyMode(provider.proxyMode);
            }
            // The OpenTu 「保留原图」 switch – a reference image travels
            // uncompressed when it is on.
            const keepOriginalBox = el('sdPKeepOriginal');
            if (keepOriginalBox) provider.keepOriginalImage = !!keepOriginalBox.checked;
        };

        // ── Field-level autosave ───────────────────────────────────────
        // The API-key input is excluded: it is write-only, so we must not
        // fire a PUT on every keystroke. It persists on blur / Enter, and
        // `saveProvider` strips the key unless it differs from the last
        // snapshot taken from the server.
        const keyInputEl = el('sdPApiKey');
        if (keyInputEl) {
            keyInputEl.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') keyInputEl.blur();
            });
            // Typing must unlock the panel immediately. `canManageModels` is
            // baked into the markup at render time, so without this the 获取模型
            // button stayed greyed out until something else forced a re-render.
            // Only the key-dependent parts are repainted – a full
            // `renderProviderDetail` here would blow away the focused input
            // and the half-typed secret on every keystroke.
            keyInputEl.addEventListener('input', () => {
                // Typing over a revealed key turns the field back into an
                // ordinary edit, so drop the "on display" marker and let the
                // normal draft/persist path take over. The cached copy is
                // cleared too, otherwise a later re-render would refill the
                // field with the superseded key.
                keyInputEl.dataset.sdRevealed = undefined;
                delete (ApiConfigState.loadedKeys || {})[provider.id];
                syncKeyState(provider, keyInputEl.value);
                refreshKeyGatedUi(provider);
            });
            keyInputEl.addEventListener('blur', () => {
                readForm();
                persistNow();
            });
        }

        // Changing 当前分组 re-fetches that group's table silently
        // (pricing-field-group.tsx:44-67).
        const pricingGroupSel = el('sdPPricingGroup');
        if (pricingGroupSel) {
            pricingGroupSel.addEventListener('change', () => {
                readForm();
                persistNow();
                fetchPricing(provider, host, true);
            });
        }

        // The API 地址 drives the 模型价格 URL. While the user types, mirror
        // the derived pricing endpoint into the pricing field so the two
        // never drift apart. `syncPricingUrlFromBase` leaves a hand-typed
        // pricing URL alone.
        const baseUrlInputEl = el('sdPBaseUrl');
        if (baseUrlInputEl) {
            baseUrlInputEl.addEventListener('input', () => {
                // The normalization is the same one `readForm` applies on
                // save, so the pricing URL is derived from the address that
                // will actually be stored.
                const raw = baseUrlInputEl.value.trim();
                provider.baseUrl = provider.apiFormat === 'openai'
                    ? normalizeModelApiBaseUrl(raw, provider.apiFormat)
                    : raw;
                syncPricingUrlFromBase(provider, provider.baseUrl);
            });
        }

        // sdPPricingUrl / sdPCny autosave on change + blur. sdPIconUrl is a url
        // input, so it is excluded from the blur binding (same as OpenTu's
        // onChange-only url field) and only persists on change.
        const autosaveTargets = ['sdPName', 'sdPBaseUrl', 'sdPPricingUrl', 'sdPCny'];
        autosaveTargets.forEach((id) => {
            const node = el(id);
            if (!node) return;
            const handler = () => { readForm(); schedulePersist(); };
            node.addEventListener('change', handler);
            if (node.tagName === 'INPUT' && node.type === 'text') {
                node.addEventListener('blur', handler);
            }
        });

        const iconInput = el('sdPIconUrl');
        if (iconInput) iconInput.addEventListener('change', () => { readForm(); schedulePersist(); });

        // A pricing URL typed by hand must survive later edits of the API
        // 地址, so remember it as "not ours". Clearing the field hands the
        // derivation back to the API 地址.
        const pricingUrlInputEl = el('sdPPricingUrl');
        if (pricingUrlInputEl) {
            pricingUrlInputEl.addEventListener('input', () => {
                const typed = pricingUrlInputEl.value.trim();
                if (typed !== derivePricingUrl(provider.baseUrl)) {
                    ApiConfigState.autoPricingUrls[provider.id] = '';
                }
            });
        }

        // The 名称 field drives the panel header, the hero avatar and the
        // sidebar row, and none of those are re-rendered by an autosave. With
        // only `change` bound, the new name surfaced after a blur – or not at
        // all, if the user switched tabs straight from the field. Writing the
        // draft and repainting the derived labels on every keystroke keeps
        // them in sync; the persist stays debounced as for the other fields.
        const nameInput = el('sdPName');
        if (nameInput) {
            nameInput.addEventListener('input', () => {
                provider.name = nameInput.value.trim();
                paintProviderName(provider, host);
            });
        }

        ['sdPType', 'sdPImageCompat', 'sdPAsync'].forEach((id) => {
            const node = el(id);
            if (node) node.addEventListener('change', () => { readForm(); persistNow(); });
        });

        // These three selects/toggles are NOT in the list above, because
        // they each need their own follow-up action on top of the plain
        // autosave:
        //
        //   – `sdPProxyMode` – the proxy decides whether the system proxy
        //     variables are honoured, and it reaches the download of the
        //     result picture too. It is a plain select, so `change` is
        //     enough.
        //   – `sdPKeepOriginal` – the switch that keeps a reference image
        //     uncompressed.
        //   – `sdPAsync` – already covered by the list above.
        //
        // Without a listener the value never reached the draft: the panel
        // showed the new selection, but `provider.proxyMode` stayed at the
        // old value, `dirty` never flipped and the server never learned
        // about it – so reopening the window showed the old mode again.
        //
        // The proxy dropdown is handled separately, because ONE control
        // writes to TWO places: while the channel follows the global
        // default the dropdown shows the GLOBAL value, so picking a mode
        // changes the default instead of the channel.
        const proxyModeSelect = el('sdPProxyMode');
        if (proxyModeSelect) {
            proxyModeSelect.addEventListener('change', () => {
                const value = normalizeProxyMode(proxyModeSelect.value);
                // The channel was inheriting → the dropdown was showing the
                // global default → the new value IS the new global default.
                if (provider.proxyMode === PROXY_MODE_INHERIT) {
                    // 「继承全局设置」 is not a global default – the global
                    // default is always one of 自动/跟随系统/直连. Re-selecting
                    // it must not wipe the current default.
                    if (value === PROXY_MODE_INHERIT) return;
                    provider.proxyMode = PROXY_MODE_INHERIT;
                    apiFetch('/api/proxy-settings', {
                        method: 'PUT',
                        body: JSON.stringify({ defaultMode: value }),
                    })
                        .then(() => {
                            showConfigToast('全局默认代理模式已更新' , 'ok');
                            return refreshProxyStatus();
                        })
                        .catch(() => showConfigToast('默认代理模式保存失败', 'error'));
                    return;
                }
                // The channel had its own mode. Picking 「继承全局设置」 hands
                // the decision back to the machine-level default; any other
                // value is the channel's own mode.
                provider.proxyMode = value;
                readForm();
                persistNow();
            });
        }

        ['sdPKeepOriginal'].forEach((id) => {
            const node = el(id);
            if (!node) return;
            node.addEventListener('change', () => { readForm(); persistNow(); });
        });

        // The GLOBAL proxy default has no dropdown of its own any more –
        // while the channel sits on 「继承全局设置」 the ONE proxy dropdown
        // doubles as the global selector (see the handler above). This
        // block is kept only as a fallback for a stale render that still
        // carries the old second control.
        const globalProxySelect = el('sdGlobalProxyMode');
        if (globalProxySelect) {
            globalProxySelect.addEventListener('change', () => {
                const mode = globalProxySelect.value;
                apiFetch('/api/proxy-settings', {
                    method: 'PUT',
                    body: JSON.stringify({ defaultMode: mode }),
                })
                    .then(() => {
                        showConfigToast('默认代理模式已更新' , 'ok');
                        return refreshProxyStatus();
                    })
                    .catch(() => showConfigToast('默认代理模式保存失败', 'error'));
            });
        }

        // Re-probe one channel, or every channel.
        //
        // The probe is lazy, so the status line often says 「尚未探测。 
        // until the first real request. This button answers it NOW – the
        // measurement is what tells the user which route is in use.
        host.querySelectorAll('[data-sd-proxy-reprobe]').forEach((node) => {
            node.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const origin = node.dataset.sdProxyOrigin || '';
                showConfigToast('正在重新探测…' , 'info');
                apiFetch('/api/proxy-settings/reprobe', {
                    method: 'POST',
                    body: JSON.stringify({ origin }),
                })
                    .then((data) => {
                        // A single-channel probe refreshes the ONE status
                        // line; the all-channel summary stays as it is.
                        return refreshProxyStatus().then(() => {
                            showConfigToast('探测完成', 'ok');
                            return data;
                        });
                    })
                    .catch(() => showConfigToast('探测失败', 'error'));
            });
        });

        const reprobeAll = host.querySelector('[data-sd-proxy-reprobe-all]');
        if (reprobeAll) {
            reprobeAll.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                showConfigToast('正在重新探测全部渠道…' , 'info');
                // The flag lives in the STATE, not on the node: the panel is
                // re-rendered when the probes come back, so a class on the
                // clicked link would be thrown away with the old DOM.
                ApiConfigState.proxyReprobing = true;
                apiFetch('/api/proxy-settings/reprobe', {
                    method: 'POST',
                    body: JSON.stringify({}),
                })
                    .then((data) => {
                        // Keep the summary so the panel can render one row
                        // per channel – WITHOUT it the click looked like it
                        // had done nothing at all.
                        ApiConfigState.proxyProbeSummary =
                            (data && data.summary) || null;
                        return refreshProxyStatus().then(() => {
                            const summary = ApiConfigState.proxyProbeSummary || [];
                            const direct = summary.filter((item) => item.mode === 'off').length;
                            showConfigToast(
                                summary.length
                                    ? '探测完成：' + summary.length + ' 个渠道，' +
                                      direct + ' 个可直连'
                                    : '探测完成',
                                'ok');
                        });
                    })
                    .catch(() => showConfigToast('探测失败', 'error'))
                    .then(() => {
                        ApiConfigState.proxyReprobing = false;
                        // Repaint so the link goes back to its normal state.
                        const main = el('sdMain');
                        if (main) render();
                    });
            });
        }

        // The 自动选择 checkbox is deliberately NOT in that list. OpenTu
        // settings-dialog.tsx:1753-1762 routes it through
        // `handleEndpointAutoSelectChange`, which immediately selects an
        // endpoint: checking it jumps to the fastest one, and un-checking it
        // pins the currently active endpoint. Letting `readForm` swallow the
        // change would flip the mode with no visible effect, so the highlight
        // would keep claiming auto mode while nothing was being routed.
        const autoBoxEl = el('sdEndpointAuto');
        if (autoBoxEl) {
            autoBoxEl.addEventListener('change', () => {
                // The mode belongs to the channel, so it is written onto the
                // draft and persisted – the choice has to survive a reopen of
                // the window, which is exactly what the user asked for.
                const applyMode = (mode) => {
                    ApiConfigState.endpointSelectionMode = mode;
                    provider.endpointMode = mode;
                };
                if (autoBoxEl.checked) {
                    applyMode('auto');
                    const best = bestEndpointOrigin(provider);
                    if (best) handleEndpointSelect(provider, host, best, 'auto');
                    else {
                        ApiConfigState.dirty = true;
                        paintSaveState();
                        schedulePersist();
                    }
                    return;
                }
                // Un-checking pins the currently active endpoint – but ONLY
                // when that endpoint belongs to this profile's list.
                //
                // OpenTu's `activeEndpoint` falls back to `bestEndpoint`
                // (settings-dialog.tsx:1384-1386), and pinning it rewrites
                // the profile's base URL (settings-dialog.tsx:1776-1779). For
                // a profile whose address the user typed by hand and which is
                // not one of the published sites, that rewrite silently
                // replaced their gateway with a published endpoint – and the
                // autosave stored it.
                //
                // So the pin is only applied when the profile's OWN address
                // already maps onto a known endpoint. Otherwise the mode
                // flips to manual and the address is left untouched.
                applyMode('manual');
                const current = currentEndpointOrigin(provider);
                const known = endpointListFor(provider).find((entry) =>
                    normalizeEndpointUrl(endpointOriginOf(entry)) === normalizeEndpointUrl(current));
                if (known) {
                    handleEndpointSelect(provider, host, normalizeEndpointUrl(endpointOriginOf(known)), 'manual');
                    return;
                }
                // The address is the user's own – keep it, and just record
                // the manual mode.
                ApiConfigState.selectedEndpointUrl = '';
                paintEndpointSelection(provider, host, current);
                ApiConfigState.dirty = true;
                paintSaveState();
                schedulePersist();
            });
        }

        host.querySelectorAll('[data-sd-secret-toggle]').forEach((btn) => {
            // OpenTu keeps the caret in the input when the eye is pressed
            // (settings-dialog.tsx:3733 `onMouseDown` preventDefault).
            btn.addEventListener('mousedown', (event) => event.preventDefault());
            btn.addEventListener('click', () => toggleSecretVisibility(provider, btn));
        });

        // The API Key info bubble is a native popover rather than a HoverTip:
        // no TDesign runtime here, so a toggled block keeps the same content.
        const keyHelpBtn = host.querySelector('[data-sd-key-help]');
        if (keyHelpBtn) {
            keyHelpBtn.addEventListener('click', () => {
                const bubble = el('sdApiKeyHelp');
                if (!bubble) return;
                bubble.hidden = !bubble.hidden;
            });
        }

        // The model rows are rendered by `modelTypeGroupsHtml`; one shared binder
        // covers the per-model and per-group controls for both the initial
        // render and every re-filter.
        bindModelRows(host, provider);

        bindEndpointRows(host, provider);

        const searchInput = el('sdModelSearch');
        const searchClear = el('sdModelSearchClear');
        if (searchInput) {
            searchInput.addEventListener('input', () => {
                filterModels(host, provider, searchInput.value.trim());
                if (searchClear) searchClear.hidden = !searchInput.value;
            });
        }
        if (searchClear) {
            searchClear.addEventListener('click', () => {
                if (!searchInput) return;
                searchInput.value = '';
                searchClear.hidden = true;
                filterModels(host, provider, '');
            });
        }

        // OpenTu settings-dialog.tsx:4276-4287 –"添加自定义模型 validates the id
        // inline and reports the reason under the panel.
        const addModelBtn = el('sdAddModel');
        if (addModelBtn) {
            addModelBtn.addEventListener('click', () => addCustomModel(provider, host));
        }

        // ── The custom-model form ──────────────────────────────────────
        // The draft lives in `ApiConfigState` so that switching the model
        // type can reset it to the per-type defaults, and so the 调用方式
        // select can be re-rendered with the options of that type.
        const customTypeSel = el('sdCustomModelType');
        if (customTypeSel) {
            customTypeSel.addEventListener('change', () => {
                const type = customTypeSel.value;
                ApiConfigState.customModelType = type;
                // OpenTu handleCustomModelTypeChange (tsx:2487-2494): the type
                // resets both the preset and the HTTP draft.
                const presetKey = DEFAULT_CUSTOM_MODEL_PRESET_BY_TYPE[type] || 'custom-http';
                ApiConfigState.customModelInterfacePreset = presetKey;
                ApiConfigState.customHttpDraft = Object.assign({}, CUSTOM_HTTP_DEFAULTS[type] || {});
                ApiConfigState.customHttpDraftType = type;
                clearCustomModelError();
                renderProviderDetail(host);
            });
        }

        const customPresetSel = el('sdCustomModelPreset');
        if (customPresetSel) {
            customPresetSel.addEventListener('change', () => {
                const value = customPresetSel.value;
                const preset = CUSTOM_MODEL_INTERFACE_PRESETS[value];
                if (!preset) return;
                ApiConfigState.customModelInterfacePreset = value;
                // OpenTu handleCustomModelInterfacePresetChange (tsx:2473-2485):
                // a preset that targets one type also switches the type, and
                // picking the custom HTTP preset opens its advanced section.
                if (preset.modelType !== 'any') {
                    ApiConfigState.customModelType = preset.modelType;
                    ApiConfigState.customHttpDraft =
                        Object.assign({}, CUSTOM_HTTP_DEFAULTS[preset.modelType] || {});
                    ApiConfigState.customHttpDraftType = preset.modelType;
                }
                if (value === 'custom-http') {
                    ApiConfigState.customHttpAdvancedOpen = true;
                }
                clearCustomModelError();
                renderProviderDetail(host);
            });
        }

        // The 「自定义接口配置」 disclosure.
        const advancedToggle = el('sdCustomHttpAdvancedToggle');
        if (advancedToggle) {
            advancedToggle.addEventListener('click', () => {
                ApiConfigState.customHttpAdvancedOpen = !ApiConfigState.customHttpAdvancedOpen;
                // The draft must survive the repaint, so it is read out of
                // the form before the panel is re-rendered.
                readCustomHttpDraft();
                renderProviderDetail(host);
            });
        }

        // Every field of the advanced section writes straight into the draft.
        bindCustomHttpDraftInputs();

        const testEndpointsBtn = el('sdEndpointTest');
        if (testEndpointsBtn) {
            testEndpointsBtn.addEventListener('click', () => {
                speedTestEndpoints(provider, host);
            });
        }

        const addEndpointBtn = el('sdEndpointAdd');
        if (addEndpointBtn) {
            const addEndpoint = () => {
                const input = el('sdEndpointInput');
                const value = (input && input.value || '').trim();
                if (!value) return;
                // OpenTu handleAddCustomEndpoint (settings-dialog.tsx:1795-1822)
                // validates the address and says why it refused it:
                //
                //   if (!/^https?:\/\/[^/]+\.[^/]+/i.test(normalizedUrl)) ← 
                //       '请输入有效的端点地址'
                //   if (endpointOptions.some(e => e.url === normalizedUrl)) ← 
                //       '端点已存在 
                //
                // The address is normalized FIRST, so the duplicate check
                // compares the same form the list stores.
                const origin = normalizeEndpointUrl(value);
                if (!/^https?:\/\/[^/]+\.[^/]+/i.test(origin)) {
                    ApiConfigState.endpointAddError = '请输入有效的端点地址';
                    renderProviderDetail(host);
                    return;
                }
                const list = ApiConfigState.customEndpointOptions || [];
                const alreadyThere = endpointListFor(provider).some((entry) =>
                    normalizeEndpointUrl(endpointOriginOf(entry)) === origin);
                if (alreadyThere) {
                    ApiConfigState.endpointAddError = '端点已存在' ;
                    renderProviderDetail(host);
                    return;
                }
                // `removable: true` marks a hand-added endpoint. OpenTu's
                // createEndpointOption(url, index, true) does the same, and
                // it is what puts the ✅ (instead of the dash) in the row's
                // remove slot (settings-dialog.tsx:3583-3597) – without it
                // a user-added endpoint could not be taken back out.
                //
                // The list is SESSION state (OpenTu `customEndpointOptions`,
                // settings-dialog.tsx:1260): it is never written to the
                // channel, so closing the settings dialog loses it.
                ApiConfigState.customEndpointOptions = list.concat([{
                    id: origin,
                    name: origin,
                    origin: origin,
                    removable: true,
                }]);
                ApiConfigState.endpointAddError = '';
                if (input) input.value = '';
                ApiConfigState.dirty = true;
                renderProviderDetail(host);
                schedulePersist();
                // OpenTu handleAddCustomEndpoint (settings-dialog.tsx:1816)
                // ends with `handleEndpointSelect(nextEndpoint.url, 'manual')`:
                // the endpoint the user just typed becomes the ACTIVE one,
                // which writes it into the API 地址 field. Without that step
                // the panel listed an address the profile did not use – the
                // API 地址 stayed empty while the panel showed the endpoint,
                // and the request went nowhere.
                handleEndpointSelect(provider, host, origin, 'manual');
            };
            addEndpointBtn.addEventListener('click', addEndpoint);
            const endpointInput = el('sdEndpointInput');
            if (endpointInput) {
                endpointInput.addEventListener('keydown', (event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    addEndpoint();
                });
                // settings-dialog.tsx:3656-3658 – typing clears the rejection
                // message, so the stale 「端点已存在「 does not sit under the
                // box while the user is correcting the address.
                endpointInput.addEventListener('input', () => {
                    if (!ApiConfigState.endpointAddError) return;
                    ApiConfigState.endpointAddError = '';
                    renderProviderDetail(host);
                });
            }
        }

        const fetchModelsBtn = el('sdFetchModels');
        if (fetchModelsBtn) {
            fetchModelsBtn.addEventListener('click', () => {
                readForm();
                // `GET /api/providers/{id}/models` proxies the upstream call
                // with the key stored on the server, so a key that is only in
                // the input must be flushed first – otherwise the dialog opens
                // against the previous (or missing) secret.
                const flush = providerHasKey(provider)
                    ? persistNow(provider)
                    : Promise.resolve(null);
                const openDialog = (saved) => {
                    // Prefer the server-normalized copy: `saveProvider` swaps
                    // the draft out, so the closed-over `provider` can be stale
                    // (and its key field still the old mask).
                    const live = (saved && findProvider(saved.id)) || findProvider(provider.id) || provider;
                    if (window.MagpieApiConfigDiscovery) {
                        window.MagpieApiConfigDiscovery.open(live);
                    }
                };
                if (flush && typeof flush.then === 'function') {
                    flush.then(openDialog, openDialog);
                } else {
                    openDialog();
                }
            });
        }

        const fetchPricingBtn = el('sdFetchPricing');
        if (fetchPricingBtn) {
            fetchPricingBtn.addEventListener('click', () => {
                readForm();
                fetchPricing(provider, host);
            });
        }

        // sdPPricingGroup is already bound to autosave above; a second
        // listener here would only flip `dirty` without ever persisting.

        // OpenTu has no explicit 保存/重置 button pair in the provider detail panel – 
        // `handleCancel` only persists on window close (settings-dialog.tsx:2968-2988).
        // We go one step further and autosave per field, so both buttons are gone.

        const deleteBtn = el('sdDeleteProvider');
        if (deleteBtn) {
            deleteBtn.addEventListener('click', () => {
                askConfirm('确定删除供应商「' + (provider.name || '') + '」？', {
                    body: '该供应商的配置和密钥都会被移除，这一步不能撤销。',
                    okText: '删除',
                    cancelText: '取消',
                    danger: true,
                }).then((ok) => {
                    if (!ok) return;
                    deleteProvider(provider.id)
                        .then(() => {
                            showConfigToast('供应商已删除', 'ok');
                            render();
                        })
                        .catch((err) => showConfigToast('删除失败：'  + err.message, 'error'));
                });
            });
        }
    }

    // Bind the endpoint rows (select + remove). Shared by the initial panel
    // paint and by `refreshEndpointList`, so a row behaves the same however
    // it was drawn.
    function bindEndpointRows(host, provider) {
        if (!host) return;

        host.querySelectorAll('[data-sd-endpoint-remove]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const origin = btn.dataset.sdEndpointRemove;
                // The hand-added half of the list is session state
                // (OpenTu `customEndpointOptions`), so removing a row only
                // touches that list.
                ApiConfigState.customEndpointOptions =
                    (ApiConfigState.customEndpointOptions || []).filter((entry) => {
                        const value = typeof entry === 'string' ? entry : (entry.origin || entry.url || '');
                        return value !== origin;
                    });
                ApiConfigState.dirty = true;
                withEndpointScrollPreserved(host, () => renderProviderDetail(host));
                schedulePersist();
            });
        });

        host.querySelectorAll('[data-sd-endpoint]').forEach((row) => {
            // OpenTu settings-dialog.tsx:3535-3545 – a row click and a
            // row Enter/Space both mean the same thing: select this endpoint
            // MANUALLY. `handleEndpointSelect` writes baseUrl, the checkbox
            // and the highlight in place, so no repaint happens and the row
            // the user pressed is still the row under the cursor on mouseup – 
            // which is what makes a single click land.
            const select = () => handleEndpointSelect(provider, host, row.dataset.sdEndpoint, 'manual');
            row.addEventListener('click', (event) => {
                // The remove button sits inside the row, so a click on it
                // bubbles here too. Its own handler already stopped it.
                if (event.target.closest('[data-sd-endpoint-remove]')) return;
                select();
            });
            // The row itself is the hit target (not just the name), so it is
            // also the focus target: Enter/Space select it like any option.
            row.addEventListener('keydown', (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                if (event.target.closest('[data-sd-endpoint-remove]')) return;
                select();
            });
        });
    }

    // OpenTu matchesProviderModelQuery (settings-dialog.tsx:783-795): the query
    // is matched against the model id, its display name and the vendor label,
    // so searching "openai" surfaces every OpenAI model.
    function matchesModelQuery(model, keyword) {
        if (!keyword) return true;
        const query = keyword.toLowerCase();
        const vendor = modelVendor(model.name);
        return String(model.name || '').toLowerCase().includes(query) ||
            modelVendorLabel(vendor).toLowerCase().includes(query) ||
            (model.label || '').toLowerCase().includes(query);
    }

    // OpenTu settings-dialog.tsx:2751-2768 – the same mutually exclusive empty
    // states as `renderModelsSection`, recomputed as the user types.
    function filterModels(host, provider, keyword) {
        const models = provider.models || [];
        const filtered = (models || []).filter((model) => matchesModelQuery(model, keyword));
        const results = el('sdModelResults');
        if (!results) return;
        if (!filtered.length) {
            results.innerHTML = models.length
                ? '<div class="sd-model-empty">没有匹配的模型，试试搜索品牌名或更完整的模型 ID。</div>'
                : (ApiConfigState.modelFetchError
                    ? '<div class="sd-model-empty sd-model-empty--error">' + ALERT_ICON +
                      '<span>' + esc(ApiConfigState.modelFetchError) + '</span></div>'
                    : '<div class="sd-model-empty">填写 API Key 后即可获取模型，获取完成后可在这里检索和浏览。</div>');
            return;
        }
        results.innerHTML = modelTypeGroupsHtml(groupModelsByType(filtered));
        bindModelRows(results, provider);
    }

    // Wire the per-model and per-group controls of a rendered group list.
    function bindModelRows(host, provider) {
        host.querySelectorAll('[data-sd-model-test]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                testSingleModel(provider, btn.dataset.sdModelTest);
            });
        });

        host.querySelectorAll('[data-sd-model-del]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const name = btn.dataset.sdModelDel;
                provider.models = (provider.models || []).filter((m) => m.name !== name);
                ApiConfigState.dirty = true;
                delete (ApiConfigState.modelStatus || {})[name];
                renderProviderDetail(host);
                schedulePersist();
            });
        });

        host.querySelectorAll('[data-sd-group-toggle]').forEach((header) => {
            const toggle = (event) => {
                if (event && event.target.closest('[data-sd-group-test]')) return;
                const key = header.dataset.sdGroupToggle;
                ApiConfigState.collapsedGroups[key] = !ApiConfigState.collapsedGroups[key];
                const collapsed = !!ApiConfigState.collapsedGroups[key];
                // The group list is toggled through the `hidden` attribute;
                // the stylesheet restores `display: none` for it (the author
                // `display: grid` would otherwise outrank the UA rule).
                const list = el('sdModelResults');
                if (list) {
                    const group = list.querySelector('[data-sd-group-list="' + key + '"]');
                    const arrow = list.querySelector('[data-sd-group-arrow="' + key + '"]');
                    if (group) group.hidden = collapsed;
                    if (arrow) arrow.innerHTML = collapsed
                        ? CHEVRON_RIGHT_ICON : CHEVRON_DOWN_ICON;
                }
                header.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
            };
            header.addEventListener('click', toggle);
            // Keyboard parity: a header is a button, so Enter / Space toggle it.
            header.addEventListener('keydown', (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                toggle(event);
            });
        });

        host.querySelectorAll('[data-sd-group-test]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                testModelGroup(provider, btn.dataset.sdGroupTest);
            });
        });
    }

    // Test every model of one type against the provider, then mark the rows
    // that answered (settings-dialog.tsx:4323-4348 launches a benchmark; we
    // run the same per-model probe serially so the status dots stay truthful).
    function testModelGroup(provider, capability) {
        const targets = (provider.models || []).filter(
            (model) => (model.capability || guessCapability(model.name)) === capability);
        if (!targets.length) return;
        showConfigToast('正在测试 ' + (MODEL_GROUP_LABELS[capability] || capability) + ' 模型…' );
        ApiConfigState.modelStatus = ApiConfigState.modelStatus || {};
        let chain = Promise.resolve();
        targets.forEach((model) => {
            chain = chain.then(() => testSingleModel(provider, model.name, true)).catch(() => {});
        });
        chain.then(() => {
            renderProviderDetail(el('sdMain'));
            showConfigToast('测试完成', 'ok');
        });
    }

    function testSingleModel(provider, modelName, silent) {
        if (!silent) showConfigToast('正在测试模型 ' + modelName + ' …' );
        // Prefer an unsaved key from the input – `provider.apiKey` is the
        // server's mask, and the `/test` endpoint resolves the stored secret
        // when the value is empty or already masked (gallery.py:880-885).
        const apiKey = String((ApiConfigState.pendingKeys || {})[provider.id] || '').trim()
            || provider.apiKey || '';
        apiFetch('/api/providers/' + encodeURIComponent(provider.id) + '/test', {
            method: 'POST',
            body: JSON.stringify({
                baseUrl: provider.baseUrl,
                apiKey: apiKey,
                apiFormat: provider.apiFormat,
                authType: provider.authType,
            }),
        }).then((res) => {
            ApiConfigState.modelStatus = ApiConfigState.modelStatus || {};
            ApiConfigState.modelStatus[modelName] = res.ok ? 'completed' : 'failed';
            if (silent) return;
            if (res.ok) showConfigToast('模型 ' + modelName + ' 可用（'  + (res.latency || 0) + ' ms）' , 'ok');
            else showConfigToast('模型 ' + modelName + ' 测试失败：'  + (res.error || '未知错误'), 'error');
        }).catch((err) => {
            ApiConfigState.modelStatus = ApiConfigState.modelStatus || {};
            ApiConfigState.modelStatus[modelName] = 'failed';
            if (!silent) showConfigToast('测试失败：'  + err.message, 'error');
        });
    }

    // OpenTu settings-dialog.tsx:4276-4287 –"添加自定义模型 validates the id
    // inline and reports the reason under the panel.
    function addCustomModel(provider, host) {
        const idInput = el('sdCustomModelId');
        const typeSel = el('sdCustomModelType');
        const labelInput = el('sdCustomModelLabel');
        const descInput = el('sdCustomModelDesc');
        const errorHost = el('sdCustomModelError');
        const id = (idInput && idInput.value || '').trim();
        const fail = (message) => {
            if (errorHost) {
                errorHost.textContent = message;
                errorHost.hidden = false;
            }
        };
        if (!id) { fail('请先填写模型 ID。' ); return; }
        const exists = (provider.models || []).some((m) => m.name === id);
        if (exists) { fail('模型 ID。'  + id + '」已存在「' ); return; }
        const entry = {
            name: id,
            capability: (typeSel && typeSel.value) || guessCapability(id),
        };
        const label = (labelInput && labelInput.value || '').trim();
        const desc = (descInput && descInput.value || '').trim();
        if (label) entry.label = label;
        if (desc) entry.description = desc;

        // The 调用方式 decides how the model is called. A 自定义 HTTP API
        // carries the user's own request definition, which is stored on the
        // model so the task queue can honour it later.
        const binding = buildCustomModelBinding();
        if (binding) entry.binding = binding;

        provider.models = normalizeChannelModels((provider.models || []).concat([entry]));
        if (errorHost) errorHost.hidden = true;
        ApiConfigState.dirty = true;
        renderProviderDetail(host);
        schedulePersist();
    }

    // Build the interface binding of the model being added.
    //
    // For the built-in 调用方式 presets this is a plain protocol/path pair
    // (the station's own routes). For 自定义 HTTP API it additionally
    // carries the manual-HTTP template the user filled in.
    function buildCustomModelBinding() {
        const presetKey = ApiConfigState.customModelInterfacePreset || 'custom-http';
        const preset = CUSTOM_MODEL_INTERFACE_PRESETS[presetKey];
        if (!preset) return null;

        const type = ApiConfigState.customModelType || 'image';
        const binding = {
            protocol: preset.protocol,
            requestSchema: preset.requestSchema,
            responseSchema: preset.responseSchema,
            submitPath: preset.submitPath,
        };
        if (preset.baseUrlStrategy) binding.baseUrlStrategy = preset.baseUrlStrategy;
        if (preset.pollPathTemplate) binding.pollPathTemplate = preset.pollPathTemplate;
        if (preset.metadata) binding.metadata = preset.metadata;

        if (presetKey !== 'custom-http') return binding;

        // The custom HTTP template – validated before it is stored, so a
        // broken JSON body or a malformed header object is reported inline
        // instead of failing later at generation time.
        const draft = currentCustomHttpDraft();
        const submitPath = String(draft.submitPath || '').trim();
        if (!submitPath) {
            setCustomModelError('请填写请求地址。' );
            return null;
        }
        let headers = {};
        try {
            headers = parseJsonObjectTemplate(draft.headersTemplate, '请求头');
        } catch (err) {
            setCustomModelError(err.message);
            return null;
        }
        let formFields = [];
        if ((draft.bodyType || 'json') === 'form-data') {
            try {
                formFields = parseFormFieldsTemplate(draft.formFieldsTemplate);
            } catch (err) {
                setCustomModelError(err.message);
                return null;
            }
        }
        if ((draft.bodyType || 'json') === 'json' && String(draft.bodyTemplate || '').trim()) {
            try {
                JSON.parse(draft.bodyTemplate);
            } catch (err) {
                setCustomModelError('JSON 请求体模板格式错误。' );
                return null;
            }
        }

        const responsePath = String(draft.responsePath || '').trim();
        const responsePaths = {};
        if (type === 'text') responsePaths.text = responsePath;
        if (type === 'image') responsePaths.imageUrls = responsePath;
        if (type === 'video') responsePaths.resultUrl = responsePath;
        if (type === 'audio') responsePaths.audioUrls = responsePath;

        const pollPath = String(draft.pollPath || '').trim();
        let pollResponsePaths;
        if (pollPath) {
            responsePaths.taskId = String(draft.taskIdPath || '').trim() || 'task_id';
            pollResponsePaths = {
                status: String(draft.statusPath || '').trim() || 'status',
                error: String(draft.errorPath || '').trim() || 'error.message',
            };
            if (type === 'audio') {
                pollResponsePaths.audioUrls =
                    String(draft.pollResultPath || '').trim() || responsePath;
            } else {
                pollResponsePaths.resultUrl =
                    String(draft.pollResultPath || '').trim() || responsePath;
            }
        }

        const manualHttp = {
            method: draft.method || 'POST',
            bodyType: draft.bodyType || 'json',
            responseKind: type === 'video' ? 'task' : type,
        };
        if (Object.keys(headers).length) manualHttp.headers = headers;
        if ((draft.bodyType === 'json' || draft.bodyType === 'raw') &&
            String(draft.bodyTemplate || '').trim()) {
            manualHttp.bodyTemplate = draft.bodyTemplate;
        }
        if (formFields.length) manualHttp.formFields = formFields;
        if (Object.keys(responsePaths).length) manualHttp.responsePaths = responsePaths;
        if (pollResponsePaths) manualHttp.pollResponsePaths = pollResponsePaths;

        binding.protocol = 'custom-http';
        binding.requestSchema = 'custom-http';
        binding.responseSchema = 'custom-http.' + (type === 'video' ? 'task' : type);
        binding.submitPath = submitPath;
        binding.pollPathTemplate = pollPath || undefined;
        binding.metadata = { manualHttp: manualHttp };
        return binding;
    }

    // Parse a JSON object template (the extra request headers).
    function parseJsonObjectTemplate(value, label) {
        const trimmed = String(value || '').trim();
        if (!trimmed) return {};
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            throw new Error(label + '不是有效 JSON。' );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(label + '必须是 JSON 对象。' );
        }
        const result = {};
        Object.keys(parsed).forEach((key) => {
            if (typeof parsed[key] !== 'string') {
                throw new Error(label + '的值。'  + key + '」必须是字符串。' );
            }
            result[key] = parsed[key];
        });
        return result;
    }

    // Parse the FormData field template (a JSON array).
    function parseFormFieldsTemplate(value) {
        const trimmed = String(value || '').trim() || '[]';
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            throw new Error('FormData 字段不是有效 JSON。' );
        }
        if (!Array.isArray(parsed)) {
            throw new Error('FormData 字段必须是 JSON 数组。' );
        }
        return parsed.map((item, index) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                throw new Error('FormData 第 ' + (index + 1) + ' 项格式错误。' );
            }
            if (typeof item.name !== 'string' || typeof item.value !== 'string') {
                throw new Error('FormData 第 ' + (index + 1) + ' 项缺少 name 或 value' );
            }
            if (item.kind !== undefined &&
                item.kind !== 'text' && item.kind !== 'file' && item.kind !== 'file-list') {
                throw new Error('FormData 第 ' + (index + 1) + ' 项 kind 无效' );
            }
            return {
                name: item.name,
                value: item.value,
                kind: item.kind || 'text',
            };
        });
    }

    // Report a validation failure under the custom-model panel.
    function setCustomModelError(message) {
        const errorHost = el('sdCustomModelError');
        if (!errorHost) return;
        errorHost.textContent = message;
        errorHost.hidden = false;
    }

    function clearCustomModelError() {
        const errorHost = el('sdCustomModelError');
        if (!errorHost) return;
        errorHost.textContent = '';
        errorHost.hidden = true;
    }

    // Read the advanced-section inputs back into the draft. Called before
    // any repaint of the custom-model panel, so a half-typed template is
    // never thrown away.
    function readCustomHttpDraft() {
        const type = ApiConfigState.customModelType || 'image';
        const defaults = CUSTOM_HTTP_DEFAULTS[type] || CUSTOM_HTTP_DEFAULTS.image;
        const draft = Object.assign({}, defaults);
        const read = (id, key) => {
            const node = el(id);
            if (node) draft[key] = node.value;
        };
        read('sdCustomHttpSubmitPath', 'submitPath');
        read('sdCustomHttpMethod', 'method');
        read('sdCustomHttpBodyType', 'bodyType');
        read('sdCustomHttpBodyTemplate', 'bodyTemplate');
        read('sdCustomHttpFormFields', 'formFieldsTemplate');
        read('sdCustomHttpHeaders', 'headersTemplate');
        read('sdCustomHttpResponsePath', 'responsePath');
        read('sdCustomHttpPollPath', 'pollPath');
        read('sdCustomHttpTaskIdPath', 'taskIdPath');
        read('sdCustomHttpStatusPath', 'statusPath');
        read('sdCustomHttpPollResultPath', 'pollResultPath');
        read('sdCustomHttpErrorPath', 'errorPath');
        ApiConfigState.customHttpDraft = draft;
        ApiConfigState.customHttpDraftType = type;
    }

    // Keep the draft in sync while the user types, and repaint the parts
    // that depend on it (the request-body editor follows the body type, and
    // the polling fields only exist when a poll path is set).
    function bindCustomHttpDraftInputs() {
        const fields = [
            ['sdCustomHttpSubmitPath', 'submitPath'],
            ['sdCustomHttpMethod', 'method'],
            ['sdCustomHttpBodyType', 'bodyType'],
            ['sdCustomHttpBodyTemplate', 'bodyTemplate'],
            ['sdCustomHttpFormFields', 'formFieldsTemplate'],
            ['sdCustomHttpHeaders', 'headersTemplate'],
            ['sdCustomHttpResponsePath', 'responsePath'],
            ['sdCustomHttpPollPath', 'pollPath'],
            ['sdCustomHttpTaskIdPath', 'taskIdPath'],
            ['sdCustomHttpStatusPath', 'statusPath'],
            ['sdCustomHttpPollResultPath', 'pollResultPath'],
            ['sdCustomHttpErrorPath', 'errorPath'],
        ];
        fields.forEach(([id, key]) => {
            const node = el(id);
            if (!node) return;
            node.addEventListener('input', () => {
                const type = ApiConfigState.customModelType || 'image';
                const draft = Object.assign(
                    {}, CUSTOM_HTTP_DEFAULTS[type] || {}, ApiConfigState.customHttpDraft || {});
                draft[key] = node.value;
                ApiConfigState.customHttpDraft = draft;
                ApiConfigState.customHttpDraftType = type;
                clearCustomModelError();
            });
        });

        // The body type and the poll path change WHICH fields are shown, so
        // they repaint the panel instead of only updating the draft.
        const bodyTypeSel = el('sdCustomHttpBodyType');
        if (bodyTypeSel) {
            bodyTypeSel.addEventListener('change', () => {
                readCustomHttpDraft();
                renderProviderDetail(el('sdMain'));
            });
        }
        const pollPathInput = el('sdCustomHttpPollPath');
        if (pollPathInput) {
            pollPathInput.addEventListener('change', () => {
                readCustomHttpDraft();
                renderProviderDetail(el('sdMain'));
            });
        }
    }

    // ── Endpoints ─────────────────────────────────────────────────────

    // `loadTuziApiEndpointOptions` (settings-dialog.tsx:1103-1113) caches the
    // published site list for the lifetime of the window and falls back to the
    // built-in table on failure (settings-dialog.tsx:1681-1692). The endpoint
    // list is a property of the upstream API, not of the profile being
    // edited, so it is loaded once into `ApiConfigState.endpointOptions` and
    // merged into every provider's panel by `endpointListFor`.
    //
    // It does NOT write the hand-added endpoint list: those are the endpoints
    // the user typed in, and they are session state. Overwriting them with
    // the published list (which is what this function used to do) replaced
    // the user's own list with a copy of the site list and marked the
    // profile dirty on a mere page load.
    let endpointLoadPromise = null;

    function loadEndpoints(provider, host) {
        if (ApiConfigState.endpointLoading) return endpointLoadPromise;
        const errorHost = el('sdEndpointError');
        if (errorHost) errorHost.innerHTML = '';
        ApiConfigState.endpointLoading = true;
        if (host) renderProviderDetail(host);

        endpointLoadPromise = apiFetch('/api/tuzi/endpoints')
            .then((res) => {
                const endpoints = (res.endpoints || []).map((entry) => ({
                    id: entry.id,
                    name: entry.name,
                    origin: entry.origin,
                    description: entry.description || '',
                }));
                // An empty payload is a failure, not an empty world: without
                // this the panel would clear itself to 「尚未配置端点「 
                ApiConfigState.endpointOptions = endpoints.length
                    ? endpoints
                    : TUZI_API_FALLBACK_ENDPOINTS;
                ApiConfigState.endpointLoadError = endpoints.length ? '' :
                    'tuzi-api 端点加载失败，已使用内置站点';
            })
            .catch((err) => {
                // Same fallback as OpenTu: keep the panel usable and say why.
                ApiConfigState.endpointOptions = TUZI_API_FALLBACK_ENDPOINTS;
                ApiConfigState.endpointLoadError = 'tuzi-api 端点加载失败，已使用内置站点';
                if (errorHost) {
                    errorHost.innerHTML = '<div class="sd-endpoint-error">' + esc(err.message) + '</div>';
                }
            })
            .finally(() => {
                ApiConfigState.endpointLoading = false;
                endpointLoadPromise = null;
                // The list changed, so every provider's resolved selection may
                // now land on a different row – re-resolve before repainting.
                if (provider) syncSelectedEndpointOrigin(provider);
                if (host) renderProviderDetail(host);
            });
        return endpointLoadPromise;
    }

    // Fetch the published site list once per window. `loadEndpoints` already
    // de-duplicates concurrent calls, so this only has to skip the fetch once
    // the list is in hand – reopening the settings window keeps the sites it
    // already knows instead of re-reading `/api/status` every time.
    //
    // The host is `sdMain` – the content panel the provider detail is
    // rendered into. It used to be `sdProviderDetail`, an element that does
    // not exist in the template, so the repaint after the fetch was a no-op
    // and the panel stayed on its empty 「尚未配置端点「 state.
    function ensureEndpointsLoaded() {
        if (ApiConfigState.endpointOptions.length) return null;
        return loadEndpoints(selectedProvider(), el('sdMain'));
    }

    function speedTestEndpoints(provider, host) {
        const errorHost = el('sdEndpointError');
        if (errorHost) errorHost.innerHTML = '';
        // Guard against a second run while one is in flight: the probe can
        // take several seconds and a double click would queue another one.
        if (ApiConfigState.speedTesting) return;
        ApiConfigState.speedTesting = true;
        // Repaint immediately so the button shows the spinner and the rows
        // show "测速中" – without this the click looked completely ignored.
        if (host) renderProviderDetail(host);

        const finish = () => {
            ApiConfigState.speedTesting = false;
        };

        // The list the server has to probe: the published tuzi-api sites plus
        // the endpoints the user added by hand. The hand-added half is
        // session state, so the server cannot know about it – the list goes
        // along in the request body.
        const targets = endpointListFor(provider)
            .map((entry) => endpointOriginOf(entry))
            .filter(Boolean);

        apiFetch('/api/tuzi/endpoints/speed-test', {
            method: 'POST',
            body: JSON.stringify({ urls: targets }),
        })
            .then((res) => {
                const results = res.endpoints || [];
                const latencies = {};
                results.forEach((entry) => {
                    latencies[entry.origin] = entry;
                });
                ApiConfigState.endpointLatencies = latencies;
                let mutated = false;
                // The probe doubles as a site lookup, so a window that never
                // managed to run `/api/tuzi/endpoints` can still show the
                // rows. It fills `endpointOptions` – the published-site list – 
                // NOT the hand-added list: having 测选 write into the custom
                // endpoints would silently rewrite the user's own list.
                if (!ApiConfigState.endpointOptions.length) {
                    ApiConfigState.endpointOptions = results.map((entry) => ({
                        id: entry.id,
                        name: entry.name,
                        origin: entry.origin,
                        description: entry.description || '',
                    }));
                    // A row may now be selectable that was not painted a moment
                    // ago, so re-resolve the highlight before the repaint.
                    syncSelectedEndpointOrigin(provider);
                }
                // Auto mode: park the active endpoint on the fastest one.
                // OpenTu settings-dialog.tsx:1842-1848 re-selects only in auto
                // mode, and routes the switch through `handleEndpointSelect`
                // so `selectedEndpointUrl` and the mode stay in step. Writing
                // `baseUrl` alone would leave the highlight on the old row,
                // because the painted row no longer derives from `baseUrl`.
                if ((ApiConfigState.endpointSelectionMode || 'auto') === 'auto') {
                    const best = pickFastest(results);
                    if (best) {
                        const nextBase = normalizeEndpointApiBaseUrl(best.origin);
                        if (nextBase !== provider.baseUrl ||
                            ApiConfigState.selectedEndpointUrl !== normalizeEndpointUrl(best.origin)) {
                            ApiConfigState.selectedEndpointUrl = normalizeEndpointUrl(best.origin);
                            provider.baseUrl = nextBase;
                            ApiConfigState.dirty = true;
                            mutated = true;
                        }
                    }
                }
                finish();
                if (host) renderProviderDetail(host);
                showConfigToast('测速完成' , 'ok');
                // Only persist when this run actually changed provider data; a plain
                // re-test leaves the stored config untouched.
                if (mutated) schedulePersist();
            })
            .catch((err) => {
                finish();
                if (host) renderProviderDetail(host);
                if (errorHost) {
                    errorHost.innerHTML = '<div class="sd-endpoint-error">' + esc(err.message) + '</div>';
                }
            });
    }

    function pickFastest(results) {
        let best = null;
        (results || []).forEach((entry) => {
            if (!entry.ok || entry.latency == null) return;
            if (!best || entry.latency < best.latency) best = entry;
        });
        return best;
    }

    // ── Pricing ───────────────────────────────────────────────────────

    // OpenTu model-pricing-service.ts:593-962. Magpie's fetch is server-backed
    // (POST /pricing/refresh) but the cache lifecycle is the same three pieces:
    //
    //   persist()  – write the cache so a reload does NOT force a re-fetch
    //                 (service.ts:958-961 ← providerPricingCacheSettings).
    //   subscribe()– push a notification so every view repaints when prices
    //                 land (service.ts:607-615). This is what was missing: the
    //                 settings dialog repainted itself, the input bar never
    //                 heard about it, so its price tags stayed blank.
    //   warmup()   – on boot, silently revalidate cached providers whose
    //                 source signature still matches (service.ts:926-956).
    //
    // Without these, `ApiConfigState.pricingCache` lived only for the session.
    const PRICING_CACHE_KEY = 'magpie_pricing_cache';
    const PRICING_CACHE_TTL_MS = 6 * 60 * 60 * 1000;   // matches OpenTu's default
    const pricingListeners = new Set();

    function onPricingChanged(listener) {
        pricingListeners.add(listener);
        return () => pricingListeners.delete(listener);
    }

    function notifyPricingChanged() {
        pricingListeners.forEach((fn) => {
            try { fn(); } catch (err) { /* a bad listener must not block others */ }
        });
        // The input bar listens for config changes to rebuild its option list;
        // a price sync is exactly that kind of change.
        notifyConfigChanged();
    }

    function persistPricingCache() {
        try {
            // The browser holds **one** pricing cache — the one of the
            // provider that was fetched last. The old code wrote that one
            // cache under *every* provider id, so the stored list held
            // N copies of the same sheet and the restore picked the first
            // one — the price sheet of a provider the user was not even
            // looking at.
            const cache = ApiConfigState.pricingCache;
            if (!cache || !cache.providerId || !cache.prices) {
                localStorage.removeItem(PRICING_CACHE_KEY);
                return;
            }
            // The entry carries the *effective* group of the sheet (``group``,
            // the field the server sends) **and** the configured one
            // (``pricingGroup``) — the reader looks at both.
            const entry = Object.assign({}, cache, {
                providerId: cache.providerId,
                group: cache.group || '',
                pricingGroup: cache.pricingGroup || cache.group || '',
                fetchedAt: cache.fetchedAt || Date.now(),
            });
            localStorage.setItem(PRICING_CACHE_KEY,
                JSON.stringify({ providers: [entry] }));
        } catch (err) { /* storage disabled or over quota – cache is best-effort */ }
    }

    /** The cache of the given provider, or the last fetched one (single-cache UI). */
    function providerPricingCache(providerId) {
        const cache = ApiConfigState.pricingCache;
        if (!cache) return null;
        if (providerId && cache.providerId && cache.providerId !== providerId) {
            // The cache belongs to another provider — it must not be
            // presented as this provider's price sheet.
            return null;
        }
        return cache.prices ? cache : null;
    }

    function isPricingCacheFresh(cache) {
        return !!cache && typeof cache.fetchedAt === 'number' &&
            (Date.now() - cache.fetchedAt) < PRICING_CACHE_TTL_MS;
    }

    /**
     * Rehydrate the cache written by a previous session so prices render on the
     * very first paint instead of blank until the user re-fetches.
     */
    function restorePricingCache() {
        let saved = null;
        try {
            const raw = localStorage.getItem(PRICING_CACHE_KEY);
            if (raw) saved = JSON.parse(raw);
        } catch (err) { saved = null; }
        const list = (saved && saved.providers) || [];
        // A provider that no longer exists can't be priced, so drop its cache.
        const known = new Set(ApiConfigState.providers.map((p) => p.id));
        const usable = list.filter((c) => c && c.providerId && known.has(c.providerId));
        if (!usable.length) return false;
        // The cache belongs to **one** provider — the one that was fetched
        // last. It is only restored when that provider is the one the
        // panel is showing; otherwise the price sheet of a different
        // supplier would be painted under the current one.
        const active = ApiConfigState.selectedProviderId;
        const entry = usable.find((c) => c.providerId === active) || null;
        if (!entry) return false;
        ApiConfigState.pricingCache = entry;
        ApiConfigState.pricingGroups = entry.groups || [];
        // The group is spelled two ways: ``group`` is the group the sheet
        // was built for, ``pricingGroup`` is the one that was configured.
        // Both are read, so either spelling works.
        ApiConfigState.pricingGroup = entry.group || entry.pricingGroup || '';
        return true;
    }

    /** True when this provider still points at the same pricing source + group. */
    function pricingSignature(provider) {
        const cache = ApiConfigState.pricingCache;
        return [String(provider.baseUrl || '').replace(/\/+$/, ''),
            provider.pricingGroup || '',
            String(cache && cache.cnyPerUsd != null ? cache.cnyPerUsd : '')].join('\n');
    }

    /**
     * OpenTu `warmupProviderCaches` (service.ts:926-956): on boot, re-fetch
     * providers whose cached source signature still matches. Fires silently so
     * the panel never flashes a spinner, and only when the cache is stale – 
     * a fresh cache renders immediately from storage with no request at all.
     */
    function warmupPricingCaches() {
        if (!ApiConfigState.pricingCache) return;
        if (isPricingCacheFresh(ApiConfigState.pricingCache)) return;
        const provider = findProvider((ApiConfigState.pricingCache || {}).providerId) ||
            ApiConfigState.providers[0];
        if (!provider) return;
        fetchPricing(provider, null, true);
    }

    // OpenTu pricing-field-group.tsx:24-41 (fetch with 同步个 state) and
    // :44-67 (changing the group re-fetches that group's table silently).
    function fetchPricing(provider, host, silent) {
        if (ApiConfigState.pricingFetching) return;
        const resultHost = el('sdPricingResult');
        if (resultHost && !silent) {
            resultHost.innerHTML = '<div class="sd-note sd-note--info">正在获取价格–</div>';
        }
        ApiConfigState.pricingFetching = true;
        const btn = el('sdFetchPricing');
        if (btn) {
            btn.disabled = true;
            btn.textContent = '同步中' ;
        }
        apiFetch('/api/providers/' + encodeURIComponent(provider.id) + '/pricing/refresh', {
            method: 'POST',
            body: JSON.stringify({
                group: provider.pricingGroup || '',
                promoteToAutoRefresh: !silent,
            }),
        }).then((res) => {
            ApiConfigState.pricingFetching = false;
            if (!res.ok) {
                if (resultHost) {
                    resultHost.innerHTML = '<div class="sd-note sd-note--error">' +
                        esc(res.error || '获取价格失败') + '</div>';
                }
                if (!silent) showConfigToast('获取价格失败：'  + (res.error || '未知错误'), 'error');
                if (host) renderProviderDetail(host);
                return;
            }
            ApiConfigState.pricingCache = res;
            ApiConfigState.pricingGroups = res.groups || [];
            ApiConfigState.pricingGroup = res.group || provider.pricingGroup || '';
            // Stamp + persist so a reload paints prices from storage instead of
            // forcing the user to fetch again (OpenTu service.ts:888-890).
            ApiConfigState.pricingCache.providerId = provider.id;
            ApiConfigState.pricingCache.fetchedAt = Date.now();
            persistPricingCache();
            if (host) renderProviderDetail(host);
            // Tell every other view (the input bar's price tags) to repaint.
            notifyPricingChanged();
            if (!silent) showConfigToast('价格信息已同步' , 'ok');
        }).catch((err) => {
            ApiConfigState.pricingFetching = false;
            if (resultHost) {
                resultHost.innerHTML = '<div class="sd-note sd-note--error">' + esc(err.message) + '</div>';
            }
            if (!silent) showConfigToast('获取价格失败：'  + err.message, 'error');
        });
    }

    // ── Model presets view ────────────────────────────────────────────

    function loadPresets() {
        return apiFetch('/api/presets')
            .then((res) => {
                ApiConfigState.presets = res.presets || [];
                ApiConfigState.activePresetId = res.activePresetId || '';
                // Re-render through `render()` rather than straight into
                // `renderPresetsView`, so the single-panel stage logic
                // (catalogue vs detail) is applied – the preset list arrives
                // asynchronously, after the view has already been painted.
                if (ApiConfigState.view === 'presets') render();
            })
            .catch(() => { /* keep the previous list */ });
    }

    function renderPresetsView(host, compactMode) {
        const presets = ApiConfigState.presets || [];
        if (!presets.length) {
            host.innerHTML = '<div class="sd-empty-panel">请选择一个默认模型预设。</div>';
            if (!compactMode) renderPresetSidebar();
            return;
        }

        if (!ApiConfigState.selectedPresetId ||
            !presets.some((p) => p.id === ApiConfigState.selectedPresetId)) {
            ApiConfigState.selectedPresetId = presets[0].id;
        }
        const preset = presets.find((p) => p.id === ApiConfigState.selectedPresetId);
        if (!compactMode) renderPresetSidebar();

        // The video route is gone from the UI (the composer's 生成类型 menu
        // only offers 图片 and Agent), so only the image and text routes are
        // counted here.
        const configured = ['imageRoute', 'textRoute', 'segmentRoute']
            .filter((key) => (preset[key] || '').trim()).length;
        // The built-in preset (system 「默认方案。  cannot be deleted – deleting
        // it would leave the catalogue with no route set to fall back on.
        const builtin = preset.builtin === true;

        if (compactMode) host.classList.add('sd-content-panel--detail');

        host.innerHTML =
            (compactMode ? compactStageHeader('模型预设',
                '在这里设置图片和文本模型的默认路由。' ,
                '返回模型预设', 'sdCompactBack') : '') +
            '<div class="sd-section">' +
            '<div class="sd-section-header"><div>' +
            '<h3 class="sd-section-title">' + esc(preset.name || '未命名预设' ) + '</h3>' +
            '<div class="sd-inline-meta">' +
            (builtin ? '<span>系统预设</span>' : '') +
            '<span>' + (preset.active ? '当前预设' : '未激活' ) + '</span>' +
            '<span>' + configured + '/3 已配置</span>' +
            '</div></div>' +
            '<div class="sd-inline-row">' +
            '<button class="sd-ghost-button" data-sd-preset-activate="' + esc(preset.id) + '"' +
            (preset.active ? ' disabled' : '') + '>设为当前预设</button>' +
            '<button class="sd-danger-button" data-sd-preset-delete="' + esc(preset.id) + '"' +
            ((presets.length <= 1 || builtin) ? ' disabled' : '') + '>删除预设</button>' +
            '</div></div>' +
            '<div class="sd-grid">' +
            '<div class="sd-field sd-field--column sd-field--full">' +
            '<label class="sd-label sd-label--stacked" for="sdPresetName">预设名称</label>' +
            '<input class="sd-input" id="sdPresetName" type="text" value="' +
            esc(preset.name || DEFAULT_PRESET_NAME) + '"' +
            (builtin ? ' data-sd-preset-builtin="1"' : '') + '>' +
            (builtin ? '<div class="sd-note sd-note--hint">系统自带的默认方案，可直接修改名称与默认路由。</div>' : '') +
            '</div></div>' +
            '<div class="sd-routes">' +
            renderPresetRouteCard('image', preset.imageRoute) +
            renderPresetRouteCard('text', preset.textRoute) +
            renderPresetRouteCard('segment', preset.segmentRoute) +
            '</div>' +
            renderGlobalKeepOriginalSection();

        if (compactMode) {
            const back = el('sdCompactBack');
            if (back) {
                back.addEventListener('click', () => {
                    ApiConfigState.compactPresetMode = 'catalog';
                    render();
                });
            }
        }

        bindPresetsView(host, preset);
    }

    // The global 「保留原图」 switch (OpenTu ``AI_KEEP_ORIGINAL_IMAGE_ENABLED``).
    //
    // OpenTu keeps this in the input bar's taskbar panel
    // (``AIInputBar.tsx:8742-8763``) as a **global** localStorage
    // preference. Magpie additionally keeps a per-channel switch (the
    // channel panel), which is the finer-grained override – the server
    // reads the task, then the channel, then this global default
    // (``magpie/task_queue.py`` ``_keep_original_image``).
    //
    // The switch lives here, next to the model routes, because this is the
    // global panel: the channel panel is per supplier, the preset panel is
    // the one setting that applies to every channel.
    function renderGlobalKeepOriginalSection() {
        const preferences = (ApiConfigState.config && ApiConfigState.config.preferences) || {};
        const enabled = !!preferences.keepOriginalImage;
        return '<div class="sd-section sd-section--compact">' +
            '<div class="sd-section-header"><div>' +
            '<h3 class="sd-section-title">参考图</h3>' +
            '</div></div>' +
            '<div class="sd-field sd-field--full sd-async-row">' +
            '<label class="sd-async-label">' +
            '<span class="sd-label sd-async-text">保留原图</span>' +
            '<span class="sd-switch"><input type="checkbox" id="sdAKeepOriginal"' +
            ' aria-describedby="sdAKeepOriginalHint"' +
            (enabled ? ' checked' : '') + '>' +
            '<span class="sd-switch__track"><span class="sd-switch__handle"></span></span>' +
            '</span>' +
            '</label>' +
            '<span class="sd-field-hint sd-async-hint" id="sdAKeepOriginalHint">' +
            '开启后参考图不压缩直接上传，保留全部细节，但上传和生成可能明显变慢。' +
            '关闭时超过 1MB 的参考图会自动压缩。渠道面板里的同名开关优先于这里的默认值。'  +
            '</span>' +
            '</div></div>';
    }

    // OpenTu renderPresetRouteCard (settings-dialog.tsx:2845-2890) – the title
    // comes from ROUTE_LABELS (tsx:143-148).
    //
    // The picker is the SAME three-column board the composer's model dropdown
    // uses (provider | vendor | model), not a flat `<select>`: a provider can
    // carry dozens of models, and a flat list makes two providers
    // indistinguishable. The panel is shared with `ai-input-bar.js` in look
    // and behaviour – same `vendor-tab-panel` markup, same CSS.
    function renderPresetRouteCard(type, value) {
        const label = ROUTE_LABELS[type];
        const options = allSelectableModels().filter((opt) => {
            if (type === 'image') return opt.capability === 'image';
            if (type === 'video') return opt.capability === 'video';
            return opt.capability !== 'image' && opt.capability !== 'video';
        });

        const current = (value || '').trim();
        const currentOption = options.find((opt) => opt.value === current);
        const displayName = currentOption
            ? currentOption.label
            : (current ? modelOptionName(current) : '未配置' );

        // The trigger mirrors the composer's minimal model trigger: a vendor
        // mark, the model name, and a chevron.
        const triggerVendor = currentOption
            ? vendorGroupKey(modelVendor(modelOptionName(currentOption.value)))
            : null;

        return '<div class="sd-route-card sd-route-card--' + type + '">' +
            '<div class="sd-route-card-top">' +
            '<div class="sd-route-card-title">' + esc(label) + '</div>' +
            '</div>' +
            '<div class="sd-route-meta">' +
            '<span>当前：'  + esc(displayName) + '</span>' +
            '</div>' +
            '<div class="sd-route-model-picker">' +
            '<span class="sd-label sd-label--stacked">默认模型</span>' +
            '<button type="button" class="sd-route-model-trigger' +
            (currentOption ? '' : ' sd-route-model-trigger--empty') + '"' +
            ' data-sd-route-trigger="' + type + '" aria-haspopup="listbox">' +
            (triggerVendor
                ? '<span class="sd-route-model-trigger-icon">' + modelVendorMark(triggerVendor, 15) + '</span>'
                : '') +
            '<span class="sd-route-model-trigger-name">' + esc(displayName) + '</span>' +
            '<span class="sd-route-model-trigger-chevron">' + CHEVRON_DOWN_ICON + '</span>' +
            '</button>' +
            '<div class="sd-route-model-panel" data-sd-route-panel="' + type + '" hidden></div>' +
            '</div>' +
            '</div>';
    }

    // The three-column model board for a preset route card.
    //
    // It mirrors the composer's panel (`ai-input-bar.js` buildModelMenu):
    // column 1 lists the providers, column 2 the vendors inside the active
    // provider, column 3 the models of the active vendor. The panel opens on
    // the currently selected model, so reopening it lands where the user left
    // off instead of on the first vendor (OpenAI).
    function openRouteModelPanel(type, anchor, onPick) {
        closeRouteModelPanel();
        const options = allSelectableModels().filter((opt) => {
            if (type === 'image') return opt.capability === 'image';
            if (type === 'video') return opt.capability === 'video';
            return opt.capability !== 'image' && opt.capability !== 'video';
        });
        if (!options.length) {
            showConfigToast('没有可用的模型，请先在供应商中获取模型' , 'warn');
            return;
        }

        const providers = (ApiConfigState.providers || []);
        const current = (ApiConfigState.selectedPresetRoutes || {})[type] || '';

        let activeProviderId = null;
        let activeVendor = null;
        let query = '';

        const groupsFor = (list) => {
            if (groupModelsByProvider) {
                return groupModelsByProvider(list, providers)
                    .filter((group) => group.vendorCategories.length);
            }
            return [];
        };

        const panel = document.createElement('div');
        panel.className = 'sd-route-model-dropdown model-dropdown__menu--panel';
        panel.setAttribute('data-sd-route-dropdown', type);

        const paint = () => {
            const searching = !!query.trim();
            const list = searching
                ? options.filter((opt) => {
                    const q = query.trim().toLowerCase();
                    const name = String(modelOptionName(opt.value) || '').toLowerCase();
                    const vendor = String(modelVendorLabel(
                        vendorGroupKey(modelVendor(modelOptionName(opt.value))))).toLowerCase();
                    return name.includes(q) || vendor.includes(q);
                })
                : options;

            const groups = groupsFor(list);
            const selectedVendor = current
                ? vendorGroupKey(modelVendor(modelOptionName(current)))
                : null;

            if (!activeProviderId || !groups.some((g) => g.providerId === activeProviderId)) {
                const selectedProvider = current ? findProvider(
                    (decodeChannelModel(current) || {}).channelId) : null;
                activeProviderId = (selectedProvider && selectedProvider.id) ||
                    (groups.length ? groups[0].providerId : null);
            }

            const group = groups.find((g) => g.providerId === activeProviderId) || groups[0] || null;
            if (!searching) {
                if (!group) {
                    activeVendor = null;
                } else if (!group.vendorCategories.some((c) => c.vendor === activeVendor)) {
                    const selectedCategory = selectedVendor
                        ? group.vendorCategories.find((c) => c.vendor === selectedVendor)
                        : null;
                    activeVendor = selectedCategory
                        ? selectedCategory.vendor
                        : (group.vendorCategories.length ? group.vendorCategories[0].vendor : null);
                }
            }

            const rows = searching
                ? list
                : ((group && group.vendorCategories.find((c) => c.vendor === activeVendor) || {}).models || []);
            const hasMiddle = !searching && group && group.vendorCategories.length > 0;

            let html = '<div class="model-dropdown__toolbar">' +
                '<div class="model-dropdown__toolbar-title">选择' + esc(ROUTE_LABELS[type] || '模型') + '</div>' +
                '<div class="model-dropdown__search">' +
                '<div class="model-dropdown__search-input-wrapper">' +
                '<span class="model-dropdown__search-icon">' + ROUTE_PANEL_SEARCH_ICON + '</span>' +
                '<input type="text" class="model-dropdown__search-input" placeholder="搜索模型名 / 展示名 / 供应商">' +
                '</div></div></div>' +
                '<div class="vendor-tab-panel vendor-tab-panel--compact' +
                (hasMiddle ? ' vendor-tab-panel--three-col' : '') + '">';

            if (!searching) {
                html += '<div class="vendor-tab-panel__tabs"><div class="vendor-tab-panel__tabs-list">';
                groups.forEach((g) => {
                    const active = g.providerId === activeProviderId;
                    html += '<button type="button" class="vendor-tab-panel__tab' +
                        (active ? ' vendor-tab-panel__tab--active' : '') +
                        '" data-sd-rp-provider="' + esc(g.providerId) + '">' +
                        '<span class="vendor-tab-panel__tab-label">' + esc(g.providerName) + '</span>' +
                        '<span class="vendor-tab-panel__tab-count">' + g.totalCount + '</span>' +
                        '</button>';
                });
                html += '</div></div>';
            }

            if (hasMiddle) {
                html += '<div class="vendor-tab-panel__middle-tabs">';
                group.vendorCategories.forEach((c) => {
                    const active = c.vendor === activeVendor;
                    html += '<button type="button" class="vendor-tab-panel__tab' +
                        (active ? ' vendor-tab-panel__tab--active' : '') +
                        '" data-sd-rp-vendor="' + esc(c.vendor) + '">' +
                        '<span class="vendor-tab-panel__tab-icon">' + modelVendorMark(c.vendor, 14) + '</span>' +
                        '<span class="vendor-tab-panel__tab-label">' + esc(c.label) + '</span>' +
                        '<span class="vendor-tab-panel__tab-count">' + c.models.length + '</span>' +
                        '</button>';
                });
                html += '</div>';
            }

            html += '<div class="vendor-tab-panel__content"><div class="model-dropdown__list-pane">' +
                '<div class="model-dropdown__list">';
            if (!rows.length) {
                html += '<div class="model-dropdown__empty"><div role="status">未找到匹配的模型</div></div>';
            } else {
                rows.forEach((opt) => {
                    const active = opt.value === current;
                    const vendor = vendorGroupKey(modelVendor(modelOptionName(opt.value)));
                    html += '<div class="model-dropdown__item' +
                        (active ? ' model-dropdown__item--selected' : '') +
                        '" data-sd-rp-model="' + esc(opt.value) + '" role="option"' +
                        ' aria-selected="' + (active ? 'true' : 'false') + '">' +
                        '<div class="model-dropdown__item-content">' +
                        '<div class="model-dropdown__item-name">' +
                        '<span class="model-dropdown__item-source-icon">' + modelVendorMark(vendor, 16) + '</span>' +
                        '<span class="model-dropdown__item-label">' + esc(modelOptionName(opt.value)) + '</span>' +
                        '</div>' +
                        '<div class="model-dropdown__item-desc">' + esc(opt.label || '') + '</div>' +
                        '</div>' +
                        (active ? '<span class="model-dropdown__item-check">' + ROUTE_PANEL_CHECK_ICON + '</span>' : '') +
                        '</div>';
                });
            }
            html += '</div></div></div></div>';

            panel.innerHTML = html;

            const input = panel.querySelector('.model-dropdown__search-input');
            if (input) {
                input.value = query;
                input.addEventListener('input', () => {
                    query = input.value;
                    paint();
                    const again = panel.querySelector('.model-dropdown__search-input');
                    if (again) {
                        again.focus();
                        again.setSelectionRange(again.value.length, again.value.length);
                    }
                });
            }

            panel.querySelectorAll('[data-sd-rp-provider]').forEach((btn) => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    activeProviderId = btn.dataset.sdRpProvider;
                    activeVendor = null;
                    paint();
                });
            });
            panel.querySelectorAll('[data-sd-rp-vendor]').forEach((btn) => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    activeVendor = btn.dataset.sdRpVendor;
                    paint();
                });
            });
            panel.querySelectorAll('[data-sd-rp-model]').forEach((row) => {
                row.addEventListener('mousedown', (e) => e.preventDefault());
                row.addEventListener('click', (e) => {
                    e.stopPropagation();
                    closeRouteModelPanel();
                    onPick(row.dataset.sdRpModel);
                });
            });
        };

        paint();
        document.body.appendChild(panel);
        routeModelPanelEl = panel;

        // Anchor the panel under the trigger, flipping it above when there is
        // not enough room below.
        const rect = anchor.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - panelRect.width - 8));
        let top = rect.bottom + 6;
        if (top + panelRect.height > window.innerHeight - 8) {
            top = Math.max(8, rect.top - panelRect.height - 6);
        }
        panel.style.left = left + 'px';
        panel.style.top = top + 'px';

        const input = panel.querySelector('.model-dropdown__search-input');
        if (input) input.focus();

        // Clicking outside dismisses the board, like the composer's dropdown.
        const onOutside = (event) => {
            if (panel.contains(event.target)) return;
            if (anchor.contains(event.target)) return;
            closeRouteModelPanel();
        };
        routeModelPanelOutside = onOutside;
        // `setTimeout` so the click that opened the panel does not close it.
        setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);
    }

    function closeRouteModelPanel() {
        if (routeModelPanelOutside) {
            document.removeEventListener('mousedown', routeModelPanelOutside, true);
            routeModelPanelOutside = null;
        }
        if (routeModelPanelEl) {
            routeModelPanelEl.remove();
            routeModelPanelEl = null;
        }
    }

    // OpenTu renderPresetList (settings-dialog.tsx:3113-3188): the summary block
    // (默认模型 + 新增预设 pill on desktop) sits above the preset list, and
    // the wide 新增预设 row closes the column.
    function renderPresetSidebar() {
        const shell = el('sdSidebarShell');
        if (!shell) return;
        const presets = ApiConfigState.presets || [];

        shell.innerHTML = presetCatalogueHtml(presets);

        const list = shell.querySelector('.sd-sidebar-list');
        if (list) {
            list.querySelectorAll('[data-sd-preset-select]').forEach((row) => {
                row.addEventListener('click', () => {
                    ApiConfigState.selectedPresetId = row.dataset.sdPresetSelect;
                    render();
                });
            });
        }

        const createBtn = shell.querySelector('[data-sd-create-preset]');
        if (createBtn) {
            createBtn.addEventListener('click', () => {
                showPresetNamePrompt();
            });
        }
    }

    // The preset catalogue markup, shared by the desktop sidebar column and
    // the single-panel catalogue stage.
    function presetCatalogueHtml(presets) {
        return '<div class="sd-sidebar-summary">' +
            '<div class="sd-sidebar-summary-row">' +
            '<span class="sd-sidebar-summary-title">默认模型</span>' +
            (isCompactViewport()
                ? '<button type="button" class="sd-sidebar-summary-action" data-sd-create-preset>新增预设</button>'
                : '') +
            '</div>' +
            (isCompactViewport()
                ? '<span class="sd-sidebar-summary-text">先选中一个预设，再进入详情页调整默认路由。</span>'
                : '') +
            '</div>' +
            '<div class="sd-sidebar-list">' +
            presets.map((preset) => {
                const active = preset.id === ApiConfigState.selectedPresetId;
                const count = ['imageRoute', 'textRoute', 'segmentRoute']
                    .filter((key) => (preset[key] || '').trim()).length;
                return '<button type="button" class="sd-sidebar-item' +
                    (active ? ' sd-sidebar-item--active' : '') +
                    '" data-sd-preset-select="' + esc(preset.id) + '">' +
                    '<span class="sd-sidebar-item-head">' +
                    '<span class="sd-sidebar-item-top">' +
                    '<span class="sd-sidebar-item-name">' + esc(preset.name || '未命名预设' ) + '</span>' +
                    (preset.builtin ? '<span class="sd-sidebar-badge">系统</span>' : '') +
                    (preset.active ? '<span class="sd-sidebar-badge sd-sidebar-badge--accent">当前</span>' : '') +
                    '</span>' +
                    (isCompactViewport() ? '<span class="sd-sidebar-item-arrow" aria-hidden="true">–</span>' : '') +
                    '</span>' +
                    '<span class="sd-sidebar-item-meta"><span>' + count + '/3 已配置</span>' +
                    (isCompactViewport()
                        ? '<span>' + (preset.active ? '正在生效' : '点击查看详情') + '</span>' : '') +
                    '</span>' +
                    '</button>';
            }).join('') +
            '</div>' +
            (isCompactViewport() ? '' :
                '<button type="button" class="sd-sidebar-add" data-sd-create-preset>' +
                '<span class="sd-sidebar-add-icon">+</span><span>新增预设</span></button>');
    }

    // OpenTu handleAddPreset opens a modal name editor; we ask inline before
    // POSTing so the sidebar keeps a single action button.
    //
    // The native ``window.prompt`` returns an empty string in this webview,
    // so asking for the name with it would silently do nothing — the
    // preset would just never be created.
    function showPresetNamePrompt() {
        askText('预设名称', '我的预设').then((answer) => {
            const name = answer == null ? '' : String(answer);
            if (!name.trim()) return;
            apiFetch('/api/presets', {
                method: 'POST',
                body: JSON.stringify({
                    name: name.trim(),
                    imageRoute: '', videoRoute: '', textRoute: '', segmentRoute: '',
                }),
            }).then((res) => {
                showConfigToast('预设已创建', 'ok');
                notifyConfigChanged();
                return loadPresets().then(() => {
                    if (res && res.preset) ApiConfigState.selectedPresetId = res.preset.id;
                    render();
                });
            }).catch((err) => showConfigToast('创建失败：' + err.message, 'error'));
        });
    }

    function bindPresetsView(host, preset) {
        const save = (patch) => {
            const payload = Object.assign({
                name: preset.name || '',
                imageRoute: preset.imageRoute || '',
                videoRoute: preset.videoRoute || '',
                textRoute: preset.textRoute || '',
                segmentRoute: preset.segmentRoute || '',
            }, patch);
            return apiFetch('/api/presets/' + encodeURIComponent(preset.id), {
                method: 'PUT',
                body: JSON.stringify(payload),
            }).then(() => {
                showConfigToast('预设已保存' , 'ok');
                // The conversation assistant reads its model from the active
                // preset's text route, so it has to repaint its badge when
                // the route changes.
                notifyConfigChanged();
                return loadPresets();
            }).catch((err) => showConfigToast('保存失败：'  + err.message, 'error'));
        };

        const nameInput = el('sdPresetName');
        if (nameInput) {
            nameInput.addEventListener('change', () => {
                const value = nameInput.value.trim();
                if (!value) {
                    nameInput.value = preset.name || '';
                    return;
                }
                preset.name = value;
                save({ name: value });
            });
        }

        // The global 「保留原图」 switch (OpenTu
        // ``AI_KEEP_ORIGINAL_IMAGE_ENABLED``). It is a **global**
        // preference – the default every channel falls back to when its
        // own switch is off. The server reads the task first, then the
        // channel, then this default (``task_queue._keep_original_image``).
        const keepOriginalBox = el('sdAKeepOriginal');
        if (keepOriginalBox) {
            keepOriginalBox.addEventListener('change', () => {
                const enabled = !!keepOriginalBox.checked;
                const config = Object.assign({}, ApiConfigState.config || {});
                config.preferences = Object.assign({}, config.preferences || {}, {
                    keepOriginalImage: enabled,
                });
                // The top-level field mirrors the preference – the server
                // reads both (``task_queue._keep_original_image``).
                config.keepOriginalImage = enabled;
                saveAiConfig(config).then(() => {
                    showConfigToast('参考图设置已保存' , 'ok');
                }).catch((err) => {
                    showConfigToast('保存失败：'  + err.message, 'error');
                });
            });
        }

        // The route pickers are three-column boards (provider | vendor | model)
        // instead of flat `<select>` dropdowns – see `renderPresetRouteCard`.
        host.querySelectorAll('[data-sd-route-trigger]').forEach((trigger) => {
            trigger.addEventListener('click', (e) => {
                e.stopPropagation();
                const type = trigger.dataset.sdRouteTrigger;
                const key = type + 'Route';
                // The panel highlights the currently selected model, so it needs
                // to know what that selection is.
                ApiConfigState.selectedPresetRoutes = ApiConfigState.selectedPresetRoutes || {};
                ApiConfigState.selectedPresetRoutes[type] = preset[key] || '';
                openRouteModelPanel(type, trigger, (value) => {
                    preset[key] = value;
                    save({ [key]: value });
                });
            });
        });

        const activateBtn = host.querySelector('[data-sd-preset-activate]');
        if (activateBtn) {
            activateBtn.addEventListener('click', () => {
                apiFetch('/api/presets/' + encodeURIComponent(activateBtn.dataset.sdPresetActivate), {
                    method: 'PUT',
                    body: JSON.stringify({ active: true }),
                }).then(() => {
                    showConfigToast('预设已设为当前*', 'ok');
                    // The active preset carries the global default text
                    // model – the conversation assistant must follow it.
                    notifyConfigChanged();
                    loadPresets();
                }).catch((err) => showConfigToast('操作失败：'  + err.message, 'error'));
            });
        }

        const deleteBtn = host.querySelector('[data-sd-preset-delete]');
        if (deleteBtn) {
            deleteBtn.addEventListener('click', () => {
                askConfirm('确定删除该预设？', {
                    body: '预设里的路由配置会被移除，这一步不能撤销。',
                    okText: '删除',
                    cancelText: '取消',
                    danger: true,
                }).then((ok) => {
                    if (!ok) return;
                    apiFetch('/api/presets/' + encodeURIComponent(deleteBtn.dataset.sdPresetDelete), {
                        method: 'DELETE',
                    }).then(() => {
                        showConfigToast('预设已删除', 'ok');
                        ApiConfigState.selectedPresetId = null;
                        notifyConfigChanged();
                        loadPresets();
                    }).catch((err) => showConfigToast('删除失败：' + err.message, 'error'));
                });
            });
        }
    }

    // ── Public API for the input bar & queue ──────────────────────────

    function allSelectableModels() {
        const result = [];
        const prices = (ApiConfigState.pricingCache && ApiConfigState.pricingCache.prices) || {};
        const catalog = window.MagpieModelCatalog || null;
        ApiConfigState.providers.forEach((provider) => {
            // A supplier without an API address + key cannot serve any model
            // (provider_ready / hasRunnableProviderConfig). The seeded
            // 「默认渠道」 ships with preloaded models but no key, so letting
            // it through put the channel itself and its models in the
            // composer's picker before the user had configured anything.
            if (!isProviderConfigured(provider)) return;
            (provider.models || []).forEach((model) => {
                const entry = {
                    value: encodeChannelModel(provider.id, model.name),
                    label: model.name + '（'  + (provider.name || provider.id) + '）' ,
                    capability: model.capability || guessCapability(model.name),
                };
                // OpenTu ModelDropdown renders every row as
                // `#shortCode · shortLabel || label` over a description, sourced
                // from the static catalogue with a pricing-table fallback
                // (ModelDropdown.tsx:925-932, 1420-1462). Magpie keeps the same
                // precedence: an explicit user description wins, then the
                // catalogue, then the price table.
                const staticConfig = catalog && catalog.getStaticModelConfig
                    ? catalog.getStaticModelConfig(model.name) : null;
                if (staticConfig) {
                    if (staticConfig.shortCode) entry.shortCode = staticConfig.shortCode;
                    if (staticConfig.shortLabel) entry.shortLabel = staticConfig.shortLabel;
                    if (staticConfig.tags && staticConfig.tags.indexOf('new') >= 0) entry.isNew = true;
                }
                if (model.label) entry.displayLabel = model.label;

                const price = prices[model.name] || null;
                if (price) {
                    // OpenTu's ModelDropdownPriceTag (tsx:161-175) shows the first
                    // two price parts inline and the full breakdown on hover.
                    const summary = formatPriceSummary(price);
                    if (summary) entry.priceSummary = summary;
                    entry.priceDetail = formatPrice(price);
                }

                const description = model.description
                    || (staticConfig && staticConfig.description)
                    || (price && price.description);
                if (description) entry.description = description;
                result.push(entry);
            });
        });
        return result;
    }

    function getModelOptions() {
        return allSelectableModels();
    }

    function findModelOption(value) {
        return allSelectableModels().find((opt) => opt.value === value) || null;
    }

    function providerForModel(value) {
        const decoded = decodeChannelModel(value);
        if (!decoded) return null;
        return findProvider(decoded.channelId);
    }

    // OpenTu `isAiConfigReady` / `resolveModelRequestConfig` plus the server's
    // `provider_ready` (api_config.py:1508): a provider is usable only when it
    // has an API address AND a key. `isProviderConfigured` also checks `enabled`,
    // so the same rule governs the model list, the config panel and sending.
    function isModelReady(value) {
        return isProviderConfigured(providerForModel(value));
    }

    function setActiveModel(value) {
        ApiConfigState.activeModel = value || '';
        const decoded = decodeChannelModel(ApiConfigState.activeModel);
        if (decoded && findProvider(decoded.channelId)) {
            ApiConfigState.selectedProviderId = decoded.channelId;
        }
        saveLocalCache();
    }

    function getActiveModel() {
        return ApiConfigState.activeModel;
    }

    function getActiveProvider() {
        return selectedProvider();
    }

    // ── Interface binding inference (OpenTu provider-routing) ──────────
    //
    // OpenTu never asks the user how many reference images a model accepts.
    // The ceiling lives on the *interface binding*, which is inferred from
    // the provider type and the model id
    // (``provider-routing/binding-inference.ts``); the limit is then read off
    // the binding metadata (``text-binding-capabilities.ts:20-30``).
    //
    // The settings dialog has no input for it – the only mention of
    // ``maxImageCount`` there is the *type* of the metadata field
    // (``settings-dialog.tsx:258-267``), never a control. This module mirrors
    // the server-side inference in ``magpie/api_config.py`` so the composer
    // and the executor agree on the ceiling.

    const DEFAULT_TEXT_IMAGE_INPUT_LIMIT = 6;
    const FLUX_3_IMAGE_MAX_IMAGE_COUNT = 10;
    const NANO_BANANA_21_MAX_IMAGE_COUNT = 14;
    const GPT_IMAGE_EDIT_MAX_IMAGE_COUNT = 16;

    // The reference-image ceiling of the whole Seedream family – the
    // upstream accepts at most ten pictures (OpenTu
    // ``seedream-adapter.ts:192-194``).
    const SEEDREAM_IMAGE_MAX_IMAGE_COUNT = 10;

    // OpenTu ``constants/seedream-flash.ts`` – Seedream 5.0 Flash.
    const SEEDREAM_FLASH_MODEL_ID = 'doubao-seedream-5-0-flash-260915';
    const SEEDREAM_FLASH_REQUEST_SCHEMA = 'tuzi.image.seedream-flash-json';
    const SEEDREAM_FLASH_SUBMIT_PATH = '/api/v3/images/generations';
    const SEEDREAM_FLASH_BASE_URL_STRATEGY = 'trim-v1';

    const TUZI_GPT_IMAGE_LEGACY_ALIASES = ['image-2', 'image2'];

    const VISION_MODEL_KEYWORDS = [
        'gemini', 'gpt-4o', 'gpt-4.1', 'gpt-4.5', 'qwen-vl', 'llava',
        'internvl', 'minicpm-v', 'glm-4v', 'yi-vl', 'vision', 'multimodal',
    ];
    const VISION_MODEL_TAGS = [
        'vision', 'multimodal', 'vl', 'image-input', 'image-understanding',
    ];

    function isTuziBaseUrl(baseUrl) {
        // The *wide* check – the same one the server does
        // (``api_config.is_tuzi_base_url``): the ten trusted Tuzi origins
        // **or** any host under ``tu-zi.com`` (OpenTu
        // ``isTuziCompatibleBaseUrl``, tuzi-api-endpoints.ts:120-136).
        //
        // The two sides have to agree: the binding inference decides the
        // submit path from this predicate, so a narrower check on one side
        // would send Seedream 5.5 to a different endpoint depending on
        // whether the composer or the executor asked.
        if (isTrustedTuziApiBaseUrl(baseUrl)) return true;
        let normalized = String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
        if (!normalized) return false;
        if (!/^https?:\/\//i.test(normalized)) normalized = 'https://' + normalized;
        let host = normalized.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
        return host === 'tu-zi.com' || host.endsWith('.tu-zi.com');
    }

    function isOfficialOpenAIProfile(provider) {
        return String((provider && provider.baseUrl) || '').toLowerCase().indexOf('api.openai.com') !== -1;
    }

    function isGptImageModel(modelId) {
        const lower = String(modelId || '').trim().toLowerCase();
        return lower.startsWith('gpt-image') || lower === 'chatgpt-image-latest';
    }

    function isTuziGPTImageAlias(modelId) {
        const lower = String(modelId || '').trim().toLowerCase();
        return TUZI_GPT_IMAGE_LEGACY_ALIASES.indexOf(lower) !== -1 || lower === 'image-2.5';
    }

    function isFlux3Model(modelId) {
        return String(modelId || '').trim() === 'flux-3-image';
    }

    /**
     * The Gemini family (OpenTu ``binding-inference.ts:73-87``).
     *
     * OpenTu recognises it by the model id and gives it the
     * ``google.generateContent`` dialect instead of the generic OpenAI
     * picture dialect.
     */
    function isGeminiFamilyModel(modelId) {
        const lower = String(modelId || '').trim().toLowerCase();
        return ['gemini', 'gemma', 'imagen', 'banana', 'learnlm']
            .some((keyword) => lower.indexOf(keyword) !== -1);
    }

    /**
     * The Nano Banana 2.1 model (OpenTu ``binding-inference.ts:407``).
     */
    function isNanoBanana21Model(modelId) {
        return String(modelId || '').trim() === 'gemini-nano-banana-2.1';
    }

    function isNanoBanana3Model(modelId) {
        const lower = String(modelId || '').trim().toLowerCase();
        return lower.indexOf('nano-banana-3') !== -1 || lower.indexOf('nano_banana_3') !== -1;
    }

    /**
     * OpenTu ``constants/model-config.ts:936-947`` – ASYNC_IMAGE_MODEL_IDS /
     * ``isAsyncImageModel``. These models answer through the asynchronous
     * ``/v1/videos`` endpoint instead of the synchronous picture route.
     */
    const ASYNC_IMAGE_MODEL_IDS = [
        'gemini-3-pro-image-preview-async',
        'gemini-3-pro-image-preview-2k-async',
        'gemini-3-pro-image-preview-4k-async',
        'mj-imagine',
    ];

    function isAsyncImageModel(modelId) {
        const lower = String(modelId || '').trim().toLowerCase();
        if (!lower) return false;
        return ASYNC_IMAGE_MODEL_IDS.some((id) => lower.indexOf(id.toLowerCase()) !== -1);
    }

    /**
     * OpenTu ``binding-inference.ts:187-192`` – ``shouldPreferAsyncImageBinding``.
     *
     * The provider-level switch turns the picture route asynchronous for
     * every image model it serves. OpenTu checks ``model.type === 'image'``;
     * Magpie passes the resolved capability in instead.
     */
    function shouldPreferAsyncImageBinding(provider, modelId, capability) {
        if (!provider || !provider.preferAsyncImageEndpoint) return false;
        if (capability === 'video') return false;
        return capability === null || capability === undefined || capability === 'image';
    }

    /**
     * The Seedream family (OpenTu ``binding-inference.ts:416-490``).
     *
     * OpenTu recognises it by the model id and gives it its own request
     * schema (``openai.image.seedream-json``) instead of the generic
     * OpenAI picture dialect.
     */
    function isSeedreamModel(modelId) {
        const id = String(modelId || '').trim().toLowerCase();
        if (id.indexOf('seedream') !== -1) return true;
        // A channel may expose the family under a spelling that does not
        // carry the name – the family tags recognise it anyway.
        const family = window.MagpieSeedreamFamily;
        return Boolean(family && family.deriveSeedreamFamilyTags(modelId).length);
    }

    /**
     * Whether the model is Seedream 5.5.
     *
     * The channel spellings (``seedream-v5.5``,
     * ``seedream-v5.5/layer-decomposition``) are the same model, so they
     * are recognised through the Seedream family tags.
     */
    function isSeedream55Model(modelId) {
        if (String(modelId || '').trim().toLowerCase() === 'doubao-seedream-5-5-261028') {
            return true;
        }
        const family = window.MagpieSeedreamFamily;
        return Boolean(family && family.isSeedreamFamily(modelId, 'seedream-5-5'));
    }

    /**
     * Whether the model is Seedream 5.0 Flash.
     *
     * The channel spelling ``seedream-v5-flash`` is the same model.
     */
    function isSeedreamFlashModel(modelId) {
        if (String(modelId || '').trim().toLowerCase() === SEEDREAM_FLASH_MODEL_ID) {
            return true;
        }
        const family = window.MagpieSeedreamFamily;
        return Boolean(family && family.isSeedreamFamily(modelId, 'seedream-5-flash'));
    }

    function isLikelyVisionCapableTextModel(modelId, tags) {
        const normalizedTags = (tags || []).map((tag) => String(tag).toLowerCase());
        if (normalizedTags.some((tag) => VISION_MODEL_TAGS.indexOf(tag) !== -1)) return true;
        const lower = String(modelId || '').trim().toLowerCase();
        return VISION_MODEL_KEYWORDS.some((keyword) => lower.indexOf(keyword) !== -1);
    }

    function resolveImageApiCompatibility(provider, modelId) {
        let configured = String((provider && provider.imageApiCompatibility) || 'auto').trim();
        if (configured === 'tuzi-compatible') configured = 'tuzi-gpt-image';
        if (configured === 'openai-gpt-image' || configured === 'tuzi-gpt-image' ||
            configured === 'openai-compatible-basic') {
            return configured;
        }
        if (isOfficialOpenAIProfile(provider) && isGptImageModel(modelId)) {
            return 'openai-gpt-image';
        }
        if (isTuziBaseUrl(provider && provider.baseUrl) &&
            (isGptImageModel(modelId) || isTuziGPTImageAlias(modelId))) {
            return 'tuzi-gpt-image';
        }
        return 'openai-compatible-basic';
    }

    function inferTextBinding(provider, modelId, tags) {
        const providerType = String((provider && provider.providerType) || 'openai-compatible').trim();
        const supportsImageInput = providerType === 'gemini-compatible' ||
            providerType === 'openai-compatible' || providerType === 'custom' ||
            isLikelyVisionCapableTextModel(modelId, tags);

        if (providerType === 'gemini-compatible') {
            return {
                protocol: 'google.generateContent',
                requestSchema: 'google.generate-content.chat-basic',
                responseSchema: 'google.generate-content.candidates',
                submitPath: '/v1beta/models/{model}:generateContent',
                baseUrlStrategy: 'trim-v1',
                metadata: {
                    text: {
                        supportsImageInput: supportsImageInput,
                        imageInputMode: supportsImageInput ? 'google-inline-data' : null,
                        maxImageCount: supportsImageInput ? DEFAULT_TEXT_IMAGE_INPUT_LIMIT : null,
                    },
                },
            };
        }
        if (providerType === 'openai-compatible' || providerType === 'custom') {
            return {
                protocol: 'openai.chat.completions',
                requestSchema: 'openai.chat.messages',
                responseSchema: 'openai.chat.choices',
                submitPath: '/chat/completions',
                metadata: {
                    text: {
                        supportsImageInput: supportsImageInput,
                        imageInputMode: supportsImageInput ? 'openai-image_url' : null,
                        maxImageCount: supportsImageInput ? DEFAULT_TEXT_IMAGE_INPUT_LIMIT : null,
                    },
                },
            };
        }
        return null;
    }

    function inferImageBinding(provider, modelId, capability, preferEdit) {
        const providerType = String((provider && provider.providerType) || 'openai-compatible').trim();
        // A Gemini-compatible channel speaks google.generateContent for its
        // picture models – it must not fall through to the generic OpenAI
        // route (OpenTu binding-inference.ts:492-508).
        if (providerType !== 'openai-compatible' && providerType !== 'custom'
            && providerType !== 'gemini-compatible') return null;

        const compatibility = resolveImageApiCompatibility(provider, modelId);
        const gptImageCompatible = isGptImageModel(modelId) ||
            (isTuziBaseUrl(provider && provider.baseUrl) && isTuziGPTImageAlias(modelId));
        const preferAsync = shouldPreferAsyncImageBinding(provider, modelId, capability);

        // The asynchronous picture route (/v1/videos + polling) wins over
        // every synchronous dialect (OpenTu binding-inference.ts:539-552).
        if (preferAsync) {
            return {
                protocol: 'openai.async.media',
                requestSchema: 'openai.async.image.form',
                responseSchema: 'openai.async.task',
                submitPath: '/videos',
                pollPathTemplate: '/videos/{taskId}',
                metadata: {
                    image: {
                        action: 'generation',
                        // OpenTu's async binding carries no ceiling, but Magpie
                        // reads maxImageCount to validate the reference-image
                        // count on the client – keep the GPT Image limit so the
                        // upload picker stays consistent.
                        maxImageCount: GPT_IMAGE_EDIT_MAX_IMAGE_COUNT,
                        supportsMask: false,
                    },
                },
            };
        }

        if (isFlux3Model(modelId) && isTuziBaseUrl(provider && provider.baseUrl)) {
            return {
                protocol: 'openai.images.generations',
                requestSchema: 'tuzi.image.flux-3-generation-json',
                responseSchema: 'openai.image.data',
                submitPath: '/images/generations',
                baseUrlStrategy: 'ensure-v1',
                metadata: {
                    image: {
                        action: 'generation',
                        maxImageCount: FLUX_3_IMAGE_MAX_IMAGE_COUNT,
                        supportsMask: false,
                    },
                },
            };
        }

        // Seedream Flash (OpenTu binding-inference.ts:416-427) – it has
        // its own request schema and always reaches the Tuzi v3 route.
        if (isSeedreamFlashModel(modelId)) {
            return {
                protocol: 'openai.images.generations',
                requestSchema: SEEDREAM_FLASH_REQUEST_SCHEMA,
                responseSchema: 'openai.image.data',
                submitPath: SEEDREAM_FLASH_SUBMIT_PATH,
                baseUrlStrategy: SEEDREAM_FLASH_BASE_URL_STRATEGY,
                metadata: {
                    image: {
                        action: 'generation',
                        maxImageCount: SEEDREAM_IMAGE_MAX_IMAGE_COUNT,
                        supportsMask: false,
                    },
                },
            };
        }

        // Seedream 5.5 on a Tuzi profile reaches the v3 route with the
        // trailing ``/v1`` stripped from the API address (OpenTu
        // binding-inference.ts:472-490). Every other Seedream model – 
        // and 5.5 on an address that does not speak the Tuzi dialect – stays
        // on ``/images/generations``.
        if (isSeedreamModel(modelId)) {
            const useTuziSeedream55V3 = isTuziBaseUrl(provider && provider.baseUrl) &&
                isSeedream55Model(modelId);
            const imageMetadata = {
                action: 'generation',
                maxImageCount: SEEDREAM_IMAGE_MAX_IMAGE_COUNT,
                supportsMask: false,
            };
            if (useTuziSeedream55V3) {
                // 5.5 answers the native layer decomposition on that route
                // (OpenTu ``services/layer-decomposition/provider.ts:620-666``).
                imageMetadata.layerDecomposition = {
                    enabled: true,
                    path: SEEDREAM_FLASH_SUBMIT_PATH,
                };
            }
            const binding = {
                protocol: 'openai.images.generations',
                requestSchema: 'openai.image.seedream-json',
                responseSchema: 'openai.image.data',
                submitPath: useTuziSeedream55V3
                    ? SEEDREAM_FLASH_SUBMIT_PATH
                    : '/images/generations',
                metadata: { image: imageMetadata },
            };
            if (useTuziSeedream55V3) binding.baseUrlStrategy = SEEDREAM_FLASH_BASE_URL_STRATEGY;
            return binding;
        }

        // The Gemini family speaks its own dialect: the picture travels
        // inside the generateContent answer as inline data. On a
        // Gemini-compatible channel every Gemini picture model takes this
        // route; on a Tuzi channel the Nano Banana 2.1 model does
        // (OpenTu binding-inference.ts:492-508).
        const geminiImageRoute = (
            providerType === 'gemini-compatible'
            && isGeminiFamilyModel(modelId)
            && !isAsyncImageModel(modelId)
        ) || (
            isTuziBaseUrl(provider && provider.baseUrl)
            && (isNanoBanana21Model(modelId) || isNanoBanana3Model(modelId))
        );
        if (geminiImageRoute) {
            return {
                protocol: 'google.generateContent',
                requestSchema: 'google.generate-content.image-inline',
                responseSchema: 'google.generate-content.parts',
                submitPath: '/v1beta/models/{model}:generateContent',
                baseUrlStrategy: 'trim-v1',
                metadata: {
                    image: {
                        action: 'generation',
                        maxImageCount: isNanoBanana3Model(modelId)
                            ? 14
                            : isNanoBanana21Model(modelId)
                            ? NANO_BANANA_21_MAX_IMAGE_COUNT
                            : DEFAULT_TEXT_IMAGE_INPUT_LIMIT,
                        supportsMask: false,
                    },
                },
            };
        }

        const generationBinding = {
            protocol: 'openai.images.generations',
            // The Seedream family speaks its own dialect – the references
            // travel inside the JSON body (``image``), never as a multipart
            // upload. The GPT Image models get their own generation dialect
            // so the upstream can tell a plain text-to-image call apart from
            // a generic OpenAI picture call (OpenTu binding-inference.ts:529-537).
            requestSchema: isSeedreamModel(modelId)
                ? 'openai.image.seedream-json'
                : (gptImageCompatible && compatibility === 'openai-gpt-image')
                    ? 'openai.image.gpt-generation-json'
                    : (gptImageCompatible && compatibility === 'tuzi-gpt-image')
                        ? 'tuzi.image.gpt-generation-json'
                        : 'openai.image.basic-json',
            responseSchema: 'openai.image.data',
            submitPath: '/images/generations',
            metadata: {
                image: {
                    action: 'generation',
                    // The generation binding itself declares no ceiling in
                    // OpenTu, but Magpie reads the ceiling off the binding to
                    // validate the reference count. A GPT Image model that is
                    // later sent an edit needs the edit ceiling, so carry it
                    // here as well.
                    maxImageCount: gptImageCompatible
                        ? GPT_IMAGE_EDIT_MAX_IMAGE_COUNT
                        : DEFAULT_TEXT_IMAGE_INPUT_LIMIT,
                    supportsMask: false,
                },
            },
        };

        // A GPT Image model reaches its *edit* route when reference images
        // are attached. OpenTu keeps BOTH bindings and lets the invocation
        // planner pick the edit one only when the request actually carries
        // reference images (``preferredRequestSchema``). Magpie resolves a
        // single binding, so the caller states whether the call is an edit.
        if (gptImageCompatible && compatibility === 'openai-gpt-image' && !preferAsync && preferEdit) {
            return {
                protocol: 'openai.images.edits',
                requestSchema: 'openai.image.gpt-edit-form',
                responseSchema: 'openai.image.data',
                submitPath: '/images/edits',
                metadata: {
                    image: {
                        action: 'edit',
                        maxImageCount: GPT_IMAGE_EDIT_MAX_IMAGE_COUNT,
                        supportsMask: true,
                    },
                },
            };
        }
        if (gptImageCompatible && compatibility === 'tuzi-gpt-image' && !preferAsync && preferEdit) {
            return {
                protocol: 'openai.images.generations',
                requestSchema: 'tuzi.image.gpt-edit-json',
                responseSchema: 'openai.image.data',
                submitPath: '/images/generations',
                metadata: {
                    image: {
                        action: 'edit',
                        maxImageCount: GPT_IMAGE_EDIT_MAX_IMAGE_COUNT,
                        supportsMask: false,
                    },
                },
            };
        }
        return generationBinding;
    }

    function inferBindingForModel(provider, modelId, capability, tags, preferEdit) {
        if (!provider) return null;
        // A hand-added model carries its own binding; that one always wins.
        const models = provider.models || [];
        for (let i = 0; i < models.length; i += 1) {
            const entry = models[i];
            if (!entry || typeof entry !== 'object') continue;
            if (entry.name !== modelId) continue;
            const binding = entry.binding;
            if (binding && typeof binding === 'object' && binding.submitPath) return binding;
            break;
        }
        const resolved = capability || guessCapability(modelId);
        if (resolved === 'text') return inferTextBinding(provider, modelId, tags);
        if (resolved === 'image') return inferImageBinding(provider, modelId, resolved, preferEdit);
        return null;
    }

    function getBindingMaxImageCount(binding) {
        const metadata = binding && binding.metadata;
        if (!metadata || typeof metadata !== 'object') return DEFAULT_TEXT_IMAGE_INPUT_LIMIT;
        const sections = ['text', 'image'];
        for (let i = 0; i < sections.length; i += 1) {
            const part = metadata[sections[i]];
            if (!part || typeof part !== 'object') continue;
            const count = Number(part.maxImageCount);
            if (Number.isFinite(count) && count > 0) return Math.floor(count);
        }
        return DEFAULT_TEXT_IMAGE_INPUT_LIMIT;
    }

    /**
     * The reference-image ceiling of ``modelId`` on ``provider``.
     *
     * Mirrors OpenTu: infer the binding, then read the ceiling off it.
     */
    function getModelMaxImageCount(provider, modelId, capability, tags) {
        const binding = inferBindingForModel(provider, modelId, capability, tags);
        if (!binding) return DEFAULT_TEXT_IMAGE_INPUT_LIMIT;
        return getBindingMaxImageCount(binding);
    }

    function openForProvider(providerId) {
        openApiConfigModal({ view: 'providers', providerId: providerId });
    }

    // ── Bootstrapping ─────────────────────────────────────────────────

    function init() {
        const discoveryBackdrop = el('sdDiscoveryModal');
        if (discoveryBackdrop) {
            discoveryBackdrop.addEventListener('click', (event) => {
                if (event.target === discoveryBackdrop && window.MagpieApiConfigDiscovery) {
                    window.MagpieApiConfigDiscovery.close();
                }
            });
        }
        // NOTE: the settings window has no backdrop element – WinBox renders its
    // own non-modal chrome and the window is closed from its title bar (or
    // Escape). There is deliberately no `sdBackdrop` click handler here.
    render();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // Expose the module for the input bar / queue panels.
    window.MagpieApiConfig = {
        state: ApiConfigState,
        open: openApiConfigModal,
        close: closeApiConfigModal,
        refresh: refreshConfig,
        load: loadConfig,
        saveProvider: saveProvider,
        deleteProvider: deleteProvider,
        saveAiConfig: saveAiConfig,
        getModelOptions: getModelOptions,
        findModelOption: findModelOption,
        providerForModel: providerForModel,
        isModelReady: isModelReady,
        setActiveModel: setActiveModel,
        getActiveModel: getActiveModel,
        getActiveProvider: getActiveProvider,
        // Binding inference – the source of the per-model reference-image
        // ceiling (OpenTu provider-routing/binding-inference.ts).
        getModelMaxImageCount: getModelMaxImageCount,
        getBindingMaxImageCount: getBindingMaxImageCount,
        inferBindingForModel: inferBindingForModel,
        openForProvider: openForProvider,
        encodeChannelModel: encodeChannelModel,
        decodeChannelModel: decodeChannelModel,
        modelOptionName: modelOptionName,
        guessCapability: guessCapability,
        normalizeChannelModels: normalizeChannelModels,
        modelVendorPalette: modelVendorPalette,
        // Vendor inference for the input bar's model dropdown (OpenTu groups the
        // list provider ← vendor ← model). Exposed so both menus read the SAME
        // keyword table instead of drifting apart.
        modelVendor: modelVendor,
        modelVendorLabel: modelVendorLabel,
        modelVendorMark: modelVendorMark,
        // The collapsed vendor key. `groupModelsByProvider` groups on THIS key,
        // so the input bar must read it too – otherwise a model whose raw vendor
        // differs from its brand alias (stability ← black-forest-labs, wan ← qwen)
        // could never be matched back to its own column.
        vendorGroupKey: vendorGroupKey,
        groupModelsByProvider: groupModelsByProvider,
        // Price-cache lifecycle (OpenTu model-pricing-service.ts). `onPricing`
        // lets the input bar repaint its price tags the moment a sync lands;
        // without it the dialog updated and the composer silently did not.
        onPricingChanged: onPricingChanged,
        warmupPricingCaches: warmupPricingCaches,
        restorePricingCache: restorePricingCache,
        fetchPricing: fetchPricing,
        // Endpoint panel internals (OpenTu provider-endpoint-utils.ts). Exposed
        // so the archived `scripts/archive/_check_endpoints.cjs` could assert
        // parity without a browser.
        normalizeEndpointUrl: normalizeEndpointUrl,
        normalizeEndpointApiBaseUrl: normalizeEndpointApiBaseUrl,
        normalizeModelApiBaseUrl: normalizeModelApiBaseUrl,
        resolveEndpointSelectionUrl: resolveEndpointSelectionUrl,
        activeEndpointOrigin: activeEndpointOrigin,
        bestEndpointOrigin: bestEndpointOrigin,
        endpointListFor: endpointListFor,
        shouldShowEndpointPanel: shouldShowEndpointPanel,
        isTuziProviderProfile: isTuziProviderProfile,
        // Switching the supplier type is switching the protocol, and the
        // address follows when it is still the default one.
        providerTypeChanged: providerTypeChanged,
        // The proxy mode has two positions only – 「直连」 and 「跟随系统」 
        normalizeProxyMode: normalizeProxyMode,
        showToast: showConfigToast,
        render: render,
        refreshPixsoStatus: refreshPixsoStatus,
    };

    // Inline handlers in gallery.html call these by name.
    window.openApiConfigModal = openApiConfigModal;
    window.closeApiConfigModal = closeApiConfigModal;
})();
