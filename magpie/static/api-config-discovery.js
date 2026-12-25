/* ═══════════════════════════════════════════════════════════════════
   Magpie — Model Discovery Dialog
   1:1 port of OpenTu 1.1.29 ``model-discovery-dialog.tsx`` +
   ``model-discovery-utils.ts``.

   The dialog shows every model the upstream returned, grouped by vendor in a
   collapsible accordion. Each vendor body splits its models into type sections
   (图片 / 视频 / 音频 / 文本, ordered by how many models each holds), and each
   row is a real checkbox row with a per-model speed-test button.

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    // model-discovery-utils.ts:7-24 — tab labels, section labels, short labels.
    const TYPE_LABELS = {
        all: '全部', image: '图片', video: '视频', audio: '音频', text: '文本',
    };

    const TYPE_SHORT_LABELS = {
        image: '图', video: '视', audio: '音', text: '文',
    };

    // Object.keys(MODEL_TYPE_LABELS) drives the tab strip (tsx:253-269).
    const TYPE_TABS = ['all', 'image', 'video', 'audio', 'text'];

    // getOrderedTypeGroups (model-discovery-utils.ts:104-123) sorts sections by
    // size, breaking ties with this preference order.
    const TYPE_TIE_BREAKER = ['text', 'image', 'video', 'audio'];

    // ── Vendor branding ─────────────────────────────────────────────────
    //
    // The vendor order, labels, palettes and brand marks all come from
    // `model-vendor-brand.js`, a 1:1 port of OpenTu's
    // `shared/ModelVendorBrand.tsx`. Keeping one table means a vendor keeps
    // one logo, one colour and one label across the provider model list and
    // the 获取模型 dialog.
    const BRAND = window.MagpieModelVendorBrand || null;

    // The vendor order mirrors the server's DISCOVERY_VENDOR_ORDER.
    const VENDOR_ORDER = BRAND
        ? BRAND.DISCOVERY_VENDOR_ORDER.slice()
        : [
            'openai', 'deepseek', 'anthropic', 'google', 'xai',
            'qwen', 'zhipu', 'minimax', 'mistral', 'meta',
            'bytedance', 'veo', 'kling', 'sora', 'runway', 'pika',
            'hunyuan', 'stepfun', 'happyhorse', 'black-forest-labs',
            'midjourney', 'suno', 'other',
        ];

    // getDiscoveryVendorLabel (shared/ModelVendorBrand) — the display names the
    // vendor rows and the search index use.
    const VENDOR_LABELS = {
        openai: 'OpenAI',
        anthropic: 'Anthropic',
        google: 'Google',
        deepseek: 'DeepSeek',
        xai: 'Grok',
        midjourney: 'Midjourney',
        stability: 'Stability AI',
        'black-forest-labs': 'Flux',
        ideogram: 'Ideogram',
        recraft: 'Recraft',
        runway: 'Runway',
        kling: 'Kling',
        minimax: 'MiniMax',
        wan: '通义万相',
        luma: 'Luma',
        pika: 'Pika',
        moonshot: 'Moonshot',
        zhipu: '智谱',
        qwen: '通义千问',
        mistral: 'Mistral',
        meta: 'Meta',
        cohere: 'Cohere',
        bytedance: '字节跳动',
        baidu: '百度',
        other: '其他',
    };

    const state = {
        target: null,
        models: [],
        selected: new Set(),
        filter: '',
        type: 'all',
        openVendors: new Set(),
        loading: false,
        error: '',
    };

    // Bumped by every `open()` — a response belonging to an older
    // generation is stale and gets dropped.
    let openGeneration = 0;

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function el(id) { return document.getElementById(id); }

    function toast(message, kind) {
        if (window.MagpieApiConfig && typeof window.MagpieApiConfig.showToast === 'function') {
            window.MagpieApiConfig.showToast(message, kind);
        }
    }

    function apiFetch(url, options) {
        return fetch(url, Object.assign({
            headers: { 'Content-Type': 'application/json' },
        }, options || {})).then((res) => {
            if (!res.ok) {
                return res.json().catch(() => ({})).then((data) => {
                    throw new Error(data.detail || ('请求失败 (' + res.status + ')'));
                });
            }
            return res.json();
        });
    }

    const SEARCH_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/></svg>';

    const CLOSE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M18 6 6 18M6 6l12 12"/></svg>';

    const CHECK_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" ' +
        'stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="m5 12 5 5L19 7"/></svg>';

    const CHEVRON_DOWN_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="m6 9 6 6 6-6"/></svg>';

    const FLASK_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M9 3h6M10 3v6.5L4.6 18a2 2 0 0 0 1.7 3h11.4a2 2 0 0 0 1.7-3L14 9.5V3"/>' +
        '<path d="M7.5 14h9"/></svg>';

    // ── Model shaping ─────────────────────────────────────────────────

    function guessCapability(name) {
        const value = String(name || '').toLowerCase();
        if (['video', 'sora', 'veo', 'kling', 'wan', 'hailuo'].some((k) => value.includes(k))) return 'video';
        if (['audio', 'tts', 'speech', 'voice', 'music', 'sound'].some((k) => value.includes(k))) return 'audio';
        if (['seedream', 'gpt-image', 'image', 'nano-banana', 'dall-e', 'dalle',
            'imagen', 'flux', 'sdxl', 'stable-diffusion', 'midjourney'].some((k) => value.includes(k))) {
            return 'image';
        }
        return 'text';
    }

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
            if (typeof item !== 'string' && item.script) entry.script = item.script;
            if (typeof item !== 'string' && item.label) entry.label = item.label;
            if (typeof item !== 'string' && item.description) entry.description = item.description;
            // The metadata the built-in catalogue knows about a model. The
            // discovery merges it into the discovered models
            // (``decorateModel``), but the normalisation rebuilt the entry
            // from scratch and threw it away — a discovered Nano Banana
            // 2.1 then showed up without its description, its tags or its
            // recommended score (OpenTu ``runtime-model-discovery.ts:
            // 1294-1340``, where the static contract always wins).
            if (typeof item !== 'string' && item.shortLabel) {
                entry.shortLabel = item.shortLabel;
            }
            if (typeof item !== 'string' && item.shortCode) {
                entry.shortCode = item.shortCode;
            }
            if (typeof item !== 'string' && item.isVip != null) {
                entry.isVip = item.isVip;
            }
            if (typeof item !== 'string' && Array.isArray(item.tags)) {
                entry.tags = item.tags.slice();
            }
            if (typeof item !== 'string' && item.recommendedScore != null) {
                entry.recommendedScore = item.recommendedScore;
            }
            result.push(entry);
        });
        return result;
    }

    function modelType(model) {
        return model.type || model.capability || guessCapability(model.id || model.name);
    }

    function modelId(model) {
        return model.id || model.name || '';
    }

    function vendorKey(model) {
        return model.vendor || 'other';
    }

    function vendorLabel(model) {
        if (BRAND) return BRAND.getDiscoveryVendorLabel(vendorKey(model));
        if (model.vendorLabel) return model.vendorLabel;
        return VENDOR_LABELS[vendorKey(model)] || vendorKey(model);
    }

    // OpenTu `getModelVendorPalette` (shared/ModelVendorBrand.tsx:569-571) reads
    // the same `MODEL_VENDOR_BRANDS` record the provider model list uses, so a
    // vendor keeps one colour across both dialogs. Prefer the server-supplied
    // `palette`, then the shared table, and only fall back to the slate default.
    function vendorPalette(model) {
        if (model.palette) return model.palette;
        if (BRAND) return BRAND.getModelVendorPalette(vendorKey(model));
        if (window.MagpieApiConfig && window.MagpieApiConfig.modelVendorPalette) {
            return window.MagpieApiConfig.modelVendorPalette(vendorKey(model));
        }
        return { accent: '#475569', surface: '#f8fafc', border: 'rgba(71, 85, 105, 0.14)' };
    }

    // The real per-vendor logo (OpenTu `ModelVendorMark`). Every model row and
    // every vendor header paints it, so a brand reads the same everywhere.
    function vendorMarkSvg(model, size) {
        if (!BRAND) return '';
        return BRAND.modelVendorMarkSvg(vendorKey(model), size || 16);
    }

    // ── Query + grouping (model-discovery-utils.ts) ────────────────────

    // matchesModelQuery: the id, its labels, its description and the vendor
    // label are all searched — so "openai" surfaces every OpenAI model.
    function matchesModelQuery(model, query) {
        const normalized = String(query || '').trim().toLowerCase();
        if (!normalized) return true;
        return [
            modelId(model),
            model.label,
            model.shortLabel,
            model.shortCode,
            model.description,
            vendorLabel(model),
        ].filter(Boolean).some((value) => String(value).toLowerCase().includes(normalized));
    }

    function visibleModels() {
        const query = state.filter;
        const typeScoped = state.type === 'all'
            ? state.models
            : state.models.filter((model) => modelType(model) === state.type);
        if (!query.trim()) return typeScoped;
        return typeScoped.filter((model) => matchesModelQuery(model, query));
    }

    // buildVendorGroups: bucket by vendor, order by DISCOVERY_VENDOR_ORDER and
    // break ties on the group size (larger first).
    function buildVendorGroups(models) {
        const buckets = {};
        models.forEach((model) => {
            const key = vendorKey(model);
            if (!buckets[key]) {
                buckets[key] = {
                    key: key,
                    models: [],
                    counts: { image: 0, video: 0, audio: 0, text: 0 },
                    selectedCount: 0,
                };
            }
            buckets[key].models.push(model);
            buckets[key].counts[modelType(model)] += 1;
            if (state.selected.has(modelId(model))) buckets[key].selectedCount += 1;
        });

        const priority = {};
        VENDOR_ORDER.forEach((key, index) => { priority[key] = index; });
        return Object.keys(buckets).map((key) => buckets[key]).sort((left, right) => {
            const lp = priority[left.key] == null ? Number.MAX_SAFE_INTEGER : priority[left.key];
            const rp = priority[right.key] == null ? Number.MAX_SAFE_INTEGER : priority[right.key];
            if (lp !== rp) return lp - rp;
            return right.models.length - left.models.length;
        });
    }

    // getOrderedTypeGroups: sections ordered by size, ties by TYPE_TIE_BREAKER.
    //
    // The models inside a section are sorted with OpenTu's display-priority
    // waterfall (``utils/model-sort.ts``) so recommended / newest models float
    // to the top — matching `model-discovery-utils.ts:getOrderedTypeGroups`.
    function orderedTypeGroups(group) {
        return ['image', 'video', 'audio', 'text']
            .filter((type) => group.counts[type] > 0)
            .map((type) => ({
                type: type,
                models: sortModels(group.models.filter((model) => modelType(model) === type)),
            }))
            .sort((left, right) => {
                if (right.models.length !== left.models.length) {
                    return right.models.length - left.models.length;
                }
                return TYPE_TIE_BREAKER.indexOf(left.type) - TYPE_TIE_BREAKER.indexOf(right.type);
            });
    }

    // Sort one model's display order using the built-in catalogue's rules.
    //
    // A discovered model carries no `recommendedScore` / `tags` of its own, so
    // look the id up in the static catalogue and merge the known metadata in
    // before comparing. Unknown models fall back to a plain id comparison.
    // The built-in catalogue of known models.
    //
    // OpenTu ``model-discovery-dialog.tsx:126-129``:
    //
    //     const recommendedModelIds = useMemo(
    //       () => models.filter((model) => getStaticModelConfig(model.id)).map((m) => m.id),
    //       [models]
    //     );
    //
    // A discovered model counts as 推荐 when its id is part of OpenTu's
    // built-in catalogue (``constants/model-config.ts``). Magpie used to
    // guess with a heuristic — "the first model of every type per vendor" —
    // which surfaced arbitrary rows. ``model-catalog.js`` is a 1:1 port of
    // that catalogue (including the ``IMAGE_PARAMETER_MODEL_ALIASES``
    // fallback), so the same ids light up here.
    const CATALOG = window.MagpieModelCatalog || null;

    // The metadata of a model, merged from the built-in catalogue.
    //
    // A discovered model carries no `shortLabel` / `tags` /
    // `recommendedScore` of its own, so the id is looked up in the static
    // catalogue and the known metadata is merged in (OpenTu
    // ``adaptRuntimeModel``, ``runtime-model-discovery.ts:1294-1340`` —
    // there the static contract always wins for a known model).
    function decorateModel(model) {
        if (!model) return model;
        const known = CATALOG
            ? CATALOG.getStaticModelConfig(modelId(model))
            : null;
        if (!known) return model;
        return Object.assign({}, model, {
            shortLabel: model.shortLabel || known.shortLabel,
            shortCode: model.shortCode || known.shortCode,
            description: model.description || known.description,
            label: model.label || known.label,
            isVip: model.isVip != null ? model.isVip : known.isVip,
            tags: model.tags || known.tags,
            recommendedScore: model.recommendedScore != null
                ? model.recommendedScore
                : known.recommendedScore,
        });
    }

    function sortModels(models) {
        const decorated = (models || []).map(decorateModel);
        if (CATALOG && typeof CATALOG.sortModelsByDisplayPriority === 'function') {
            return CATALOG.sortModelsByDisplayPriority(decorated);
        }
        return decorated.sort((left, right) =>
            String(modelId(left)).localeCompare(String(modelId(right))));
    }

    function countByType(models) {
        const counts = { all: models.length, image: 0, video: 0, audio: 0, text: 0 };
        models.forEach((model) => {
            const type = modelType(model);
            if (counts[type] == null) counts[type] = 0;
            counts[type] += 1;
        });
        return counts;
    }

    function selectedModels() {
        return state.models.filter((model) => state.selected.has(modelId(model)));
    }

    // ── Recommendation ─────────────────────────────────────────────────
    //
    // OpenTu ``model-discovery-dialog.tsx:126-129``:
    //
    //     const recommendedModelIds = useMemo(
    //       () => models.filter((model) => getStaticModelConfig(model.id)).map((m) => m.id),
    //       [models]
    //     );
    //
    // A discovered model counts as 推荐 when its id is part of OpenTu's
    // built-in catalogue (``constants/model-config.ts``). Magpie used to
    // guess with a heuristic — "the first model of every type per vendor" —
    // which surfaced arbitrary rows. ``model-catalog.js`` is a 1:1 port of
    // that catalogue (including the ``IMAGE_PARAMETER_MODEL_ALIASES``
    // fallback), so the same ids light up here.

    function isRecommendedModel(model) {
        // Without the catalogue there is no honest answer — guessing again
        // would bring back the arbitrary rows. Recommend nothing instead.
        return CATALOG ? CATALOG.isRecommendedModel(modelId(model)) : false;
    }

    function recommendedModelIds() {
        // OpenTu derives this from `models` (every discovered model), not
        // from `visibleModels`, so filtering and searching do not change
        // what 「选中推荐模型」 picks (tsx:128-131).
        return state.models
            .filter((model) => isRecommendedModel(model))
            .map((model) => modelId(model));
    }

    // ── Rendering ─────────────────────────────────────────────────────

    function render() {
        renderStats();
        renderTabs();
        renderBody();
        renderFooter();
    }

    // tsx:212-228 — three header pills: 已发现 / 品牌 / 已选 (accent).
    function renderStats() {
        const host = el('mddStats');
        if (!host) return;
        const brandCount = new Set(state.models.map(vendorKey)).size;
        host.innerHTML =
            '<span class="mdd-stat">已发现 ' + state.models.length + '</span>' +
            '<span class="mdd-stat">品牌 ' + brandCount + '</span>' +
            '<span class="mdd-stat mdd-stat--accent">已选 ' + state.selected.size + '</span>';
    }

    function renderTabs() {
        const host = el('mddTypeTabs');
        if (!host) return;
        const counts = countByType(state.models);
        host.innerHTML = TYPE_TABS.map((key) =>
            '<button class="mdd-type-tab' + (state.type === key ? ' mdd-type-tab--active' : '') +
            '" data-mdd-type="' + key + '">' +
            '<span>' + esc(TYPE_LABELS[key]) + '</span>' +
            '<span class="mdd-type-tab-count">' + (counts[key] || 0) + '</span>' +
            '</button>'
        ).join('');
        host.querySelectorAll('[data-mdd-type]').forEach((btn) => {
            btn.addEventListener('click', () => {
                state.type = btn.dataset.mddType;
                render();
            });
        });
    }

    function renderBody() {
        const host = el('sdDiscoveryBody');
        if (!host) return;

        if (state.loading) {
            host.innerHTML = '<div class="mdd-empty">正在从上游拉取模型列表…</div>';
            return;
        }
        if (state.error) {
            host.innerHTML = '<div class="mdd-empty mdd-empty--error">' +
                '<span>' + esc(state.error) + '</span></div>';
            return;
        }
        if (!state.models.length) {
            host.innerHTML = '<div class="mdd-empty">暂无模型</div>';
            return;
        }

        const models = visibleModels();
        if (!models.length) {
            host.innerHTML = '<div class="mdd-empty">' +
                (state.filter.trim() ? '没有匹配的模型' : '暂无模型') + '</div>';
            return;
        }

        const groups = buildVendorGroups(models);
        host.innerHTML = '<div class="mdd-group-list">' +
            groups.map((group) => {
                const sample = group.models[0];
                const palette = vendorPalette(sample);
                const expanded = state.openVendors.has(group.key);
                const typeGroups = orderedTypeGroups(group);

                const metaPills = typeGroups.map((entry) =>
                    '<span class="mdd-vendor-meta-pill">' +
                    esc(TYPE_SHORT_LABELS[entry.type]) + ' ' + entry.models.length + '</span>').join('');

                const header = '<button type="button" class="mdd-vendor-header" data-mdd-vendor="' +
                    esc(group.key) + '">' +
                    '<div class="mdd-vendor-main">' +
                    // OpenTu paints the real brand mark here (`ModelVendorMark`,
                    // model-discovery-dialog.tsx:307). Fall back to the tinted
                    // initial when the brand module is unavailable.
                    '<span class="mdd-vendor-logo-shell">' +
                    (vendorMarkSvg(sample, 22)
                        ? '<span class="mdd-vendor-mark">' + vendorMarkSvg(sample, 22) + '</span>'
                        : '<span class="mdd-vendor-badge">' +
                          esc(String(vendorLabel(sample)).charAt(0).toUpperCase()) + '</span>') +
                    '</span>' +
                    '<div class="mdd-vendor-copy">' +
                    '<span class="mdd-vendor-name">' + esc(vendorLabel(sample)) + '</span>' +
                    '<div class="mdd-vendor-meta">' + metaPills + '</div>' +
                    '</div>' +
                    '</div>' +
                    '<span class="mdd-vendor-spacer"></span>' +
                    '<div class="mdd-vendor-side">' +
                    (group.selectedCount > 0
                        ? '<span class="mdd-vendor-selected">已选 ' + group.selectedCount + '</span>'
                        : '') +
                    '<span class="mdd-vendor-count">' + group.models.length + '</span>' +
                    '<span class="mdd-vendor-chevron' + (expanded ? ' mdd-vendor-chevron--expanded' : '') +
                    '">' + CHEVRON_DOWN_ICON + '</span>' +
                    '</div>' +
                    '</button>';

                const body = expanded
                    ? '<div class="mdd-vendor-body">' +
                      typeGroups.map((entry) =>
                        '<div class="mdd-type-section">' +
                        '<div class="mdd-type-section-header">' +
                        '<span class="mdd-type-section-title">' + esc(TYPE_LABELS[entry.type]) + '</span>' +
                        '<span class="mdd-type-section-count">' + entry.models.length + '</span>' +
                        '</div>' +
                        '<div class="mdd-model-stack">' +
                        entry.models.map(modelItemHtml).join('') +
                        '</div>' +
                        '</div>'
                      ).join('') +
                      '</div>'
                    : '';

                return '<section class="mdd-vendor-group' + (expanded ? ' mdd-vendor-group--expanded' : '') +
                    '" style="--vendor-accent:' + esc(palette.accent) +
                    ';--vendor-surface:' + esc(palette.surface) +
                    ';--vendor-border:' + esc(palette.border) + '">' +
                    header + body + '</section>';
            }).join('') +
            '</div>';

        host.querySelectorAll('[data-mdd-vendor]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const key = btn.dataset.mddVendor;
                // toggleVendor (tsx:196-206): opening one vendor closes the rest.
                if (state.openVendors.has(key)) state.openVendors.delete(key);
                else {
                    state.openVendors.clear();
                    state.openVendors.add(key);
                }
                renderBody();
            });
        });

        host.querySelectorAll('[data-mdd-model]').forEach((input) => {
            input.addEventListener('change', () => {
                const id = input.dataset.mddModel;
                if (input.checked) state.selected.add(id);
                else state.selected.delete(id);
                renderStats();
                renderBody();
                renderFooter();
            });
        });

        host.querySelectorAll('[data-mdd-model-test]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                testModel(btn.dataset.mddModelTest);
            });
        });
    }

    // tsx:370-419 — one label per model: hidden checkbox, custom checkmark,
    // the id, and a per-model speed-test button. Magpie additionally paints the
    // vendor's real brand mark in front of the model name, so a row reads as
    // "<brand logo> gpt-image-2" instead of a bare id.
    function modelItemHtml(model) {
        const id = modelId(model);
        const checked = state.selected.has(id);
        const mark = vendorMarkSvg(model, 16);
        const recommended = isRecommendedModel(model);
        return '<label class="mdd-item' + (checked ? ' mdd-item--checked' : '') + '">' +
            '<input type="checkbox" class="mdd-checkbox" data-mdd-model="' + esc(id) + '"' +
            (checked ? ' checked' : '') + '>' +
            '<span class="mdd-checkmark">' + (checked ? CHECK_ICON : '') + '</span>' +
            (mark ? '<span class="mdd-item-mark" title="' + esc(vendorLabel(model)) + '">' +
                mark + '</span>' : '') +
            '<div class="mdd-item-body">' +
            '<div class="mdd-item-id' + (checked ? ' mdd-item-id--checked' : '') + '">' +
            esc(id) +
            (recommended && !checked ? '<span class="mdd-item-recommended">推荐</span>' : '') +
            '</div>' +
            '</div>' +
            '<button type="button" class="mdd-item-test" data-mdd-model-test="' + esc(id) +
            '" title="测试此模型">' + FLASK_ICON + '</button>' +
            '</label>';
    }

    // tsx:431-470 — 已选 N 个 · 图/视/文 on the left, bulk actions in the middle
    // and 取消 / 添加模型 pinned to the right.
    function renderFooter() {
        const countHost = el('sdDiscoveryCount');
        if (countHost) {
            const selected = selectedModels();
            const counts = countByType(selected);
            countHost.textContent = '已选 ' + selected.length + ' 个 · 图 ' + counts.image +
                ' / 视 ' + counts.video + ' / 文 ' + counts.text;
        }

        const models = visibleModels();
        const allVisibleSelected = models.length > 0 &&
            models.every((model) => state.selected.has(modelId(model)));

        const bulkAll = el('sdDiscoverySelectAll');
        if (bulkAll) {
            bulkAll.textContent = allVisibleSelected ? '取消当前筛选' : '全选';
            bulkAll.disabled = models.length === 0;
        }

        const recommended = recommendedModelIds();
        const allRecommendedSelected = recommended.length > 0 &&
            recommended.every((id) => state.selected.has(id));
        const recommendedBtn = el('sdDiscoverySelectRecommended');
        if (recommendedBtn) {
            recommendedBtn.disabled = recommended.length === 0 || allRecommendedSelected;
        }

        const resetBtn = el('sdDiscoveryReset');
        if (resetBtn) resetBtn.disabled = state.selected.size === 0;
    }

    // ── Actions ───────────────────────────────────────────────────────

    function open(target) {
        if (!target) return;
        state.target = target;
        state.models = [];
        state.selected = new Set((target.models || []).map((m) => m.name));
        state.filter = '';
        state.type = 'all';
        state.openVendors = new Set();
        state.loading = true;
        state.error = '';

        // Every `open()` gets its own generation number. A response that
        // arrives after a newer `open()` is stale and must not overwrite
        // the state of the newer dialog — otherwise a slow provider (or a
        // slow network) makes the model list of the *previous* supplier
        // appear under the current one.
        const generation = ++openGeneration;

        const modal = el('sdDiscoveryModal');
        if (modal) modal.classList.remove('hidden');
        const filterInput = el('sdDiscoveryFilter');
        if (filterInput) filterInput.value = '';
        const subtitle = el('mddSubtitle');
        if (subtitle) {
            subtitle.textContent = '从 ' + (target.name || '当前供应商') + ' 拉取可用模型，按厂商分组选择';
        }
        render();

        apiFetch('/api/providers/' + encodeURIComponent(target.id) + '/models')
            .then((res) => {
                if (generation !== openGeneration) return;
                state.loading = false;
                if (!res.ok) {
                    state.error = res.error || '拉取模型失败';
                    setFetchError(state.error);
                    render();
                    return;
                }
                state.models = res.models || [];
                setFetchError('');
                // tsx:60-75: expand the vendor that already has selections,
                // otherwise the first one — so the list is never fully empty.
                const groups = buildVendorGroups(state.models);
                const initial = groups.find((group) => group.selectedCount > 0) || groups[0];
                if (initial) state.openVendors.add(initial.key);
                render();
            })
            .catch((err) => {
                if (generation !== openGeneration) return;
                state.loading = false;
                state.error = err.message;
                setFetchError(state.error);
                render();
            });
    }

    // OpenTu's `runtimeState.status` / `runtimeState.error`
    // (settings-dialog.tsx:2513-2514) live in the settings dialog; the model
    // empty state reads them from there. Mirror the failure here so the
    // provider panel can render `模型获取失败，请稍后重试`.
    function setFetchError(message) {
        if (!window.MagpieApiConfig || !window.MagpieApiConfig.state) return;
        window.MagpieApiConfig.state.modelFetchError = message || '';
    }

    function close() {
        const modal = el('sdDiscoveryModal');
        if (modal) modal.classList.add('hidden');
        state.target = null;
    }

    function toggleVisibleModels() {
        const ids = visibleModels().map(modelId);
        const allSelected = ids.length > 0 && ids.every((id) => state.selected.has(id));
        if (allSelected) {
            ids.forEach((id) => state.selected.delete(id));
        } else {
            ids.forEach((id) => state.selected.add(id));
        }
        render();
    }

    function selectRecommended() {
        recommendedModelIds().forEach((id) => state.selected.add(id));
        render();
    }

    function clearAll() {
        state.selected.clear();
        render();
    }

    // The dialog's per-row test button (tsx:403-413 `onTestModel`).
    function testModel(modelIdValue) {
        const target = state.target;
        if (!target) return;
        toast('正在测试模型 ' + modelIdValue + ' …');
        // `target.apiKey` is the server's *mask*, never the secret. When the
        // user has typed a key that is not saved yet, the plaintext lives in
        // the main panel's pending-key map — use it so the test does not send
        // a censored string. Falling back to the mask keeps a saved key
        // working: the server resolves the stored secret when the incoming
        // value is empty or already masked (gallery.py:880-885).
        const pending = ((window.MagpieApiConfig
            && window.MagpieApiConfig.state
            && window.MagpieApiConfig.state.pendingKeys) || {})[target.id];
        const apiKey = String(pending || '').trim() || target.apiKey || '';
        apiFetch('/api/providers/' + encodeURIComponent(target.id) + '/test', {
            method: 'POST',
            body: JSON.stringify({
                baseUrl: target.baseUrl,
                apiKey: apiKey,
                apiFormat: target.apiFormat,
                authType: target.authType,
                model: modelIdValue,
            }),
        }).then((res) => {
            if (res.ok) toast('模型 ' + modelIdValue + ' 可用（' + (res.latency || 0) + ' ms）', 'ok');
            else toast('模型 ' + modelIdValue + ' 测试失败：' + (res.error || '未知错误'), 'error');
        }).catch((err) => toast('测试失败：' + err.message, 'error'));
    }

    function apply() {
        const target = state.target;
        if (!target) return;
        const previous = new Map((target.models || []).map((m) => [m.name, m]));
        const discovered = new Map(state.models.map((m) => [modelId(m), m]));
        const models = [];
        state.selected.forEach((id) => {
            const existing = previous.get(id);
            if (existing) {
                // A model the channel already had: its own fields win, but
                // the fields the catalogue knows and the channel does not
                // are filled in — a channel created before the catalogue
                // learned about a model would otherwise keep a bare row.
                const known = CATALOG
                    ? CATALOG.getStaticModelConfig(id)
                    : null;
                models.push(known
                    ? Object.assign({}, known, existing)
                    : Object.assign({}, existing));
                return;
            }
            const found = discovered.get(id);
            // The discovered model keeps its own fields **and** the ones
            // the built-in catalogue knows (OpenTu
            // ``adaptRuntimeModel``). The metadata used to be dropped
            // here — the discovery merged it for the display only, and
            // this rebuilt a bare ``{name, capability}`` row.
            const merged = decorateModel(found);
            models.push(Object.assign({}, merged || {}, {
                name: id,
                capability: found ? modelType(found) : guessCapability(id),
            }));
        });
        target.models = normalizeChannelModels(models);
        setFetchError('');
        if (window.MagpieApiConfig) {
            window.MagpieApiConfig.state.dirty = true;
            // Keep the provider catalogue in sync with the new model list.
            const provider = window.MagpieApiConfig.state.providers.find((p) => p.id === target.id);
            if (provider) provider.models = target.models;
            window.dispatchEvent(new CustomEvent('magpie:config-changed'));
            if (typeof window.MagpieApiConfig.render === 'function') {
                window.MagpieApiConfig.render();
            }
        }
        close();
        toast('已更新模型清单', 'ok');
    }

    // ── Bootstrapping ─────────────────────────────────────────────────

    function init() {
        const filterInput = el('sdDiscoveryFilter');
        if (filterInput) {
            filterInput.addEventListener('input', () => {
                state.filter = filterInput.value || '';
                renderBody();
            });
        }
        const selectAllBtn = el('sdDiscoverySelectAll');
        if (selectAllBtn) selectAllBtn.addEventListener('click', toggleVisibleModels);
        const recommendedBtn = el('sdDiscoverySelectRecommended');
        if (recommendedBtn) recommendedBtn.addEventListener('click', selectRecommended);
        const resetBtn = el('sdDiscoveryReset');
        if (resetBtn) resetBtn.addEventListener('click', clearAll);
        const cancelBtn = el('sdDiscoveryCancel');
        if (cancelBtn) cancelBtn.addEventListener('click', close);
        const confirmBtn = el('sdDiscoveryConfirm');
        if (confirmBtn) confirmBtn.addEventListener('click', apply);
        const closeBtn = el('sdDiscoveryClose');
        if (closeBtn) closeBtn.addEventListener('click', close);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.MagpieApiConfigDiscovery = {
        state: state,
        open: open,
        close: close,
        apply: apply,
        selectAll: toggleVisibleModels,
        clearAll: clearAll,
        selectRecommended: selectRecommended,
    };

    // Inline handlers in gallery.html call this by name.
    window.closeDiscoveryModal = close;
})();