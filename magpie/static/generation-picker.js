/* ═══════════════════════════════════════════════════════════════════
   Magpie — 生成参数选择器（共享模块）

   图库输入栏（``ai-input-bar.js``）和批量画布（``batch-canvas.js``）
   需要**完全一致**的「模型选择 + 生成参数 + 数量」交互与样式。

   所以这套逻辑只有一份实现，就放在这里 —— 两个调用方各自传入一个
   ``ctx``（上下文）描述自己的状态，两边渲染出来的 DOM 和走的判断
   逻辑完全一样。

   搬过来的部分（OpenTu 1.1.29 原型）：
     • KeyboardDropdown.tsx      → ``dd``（浮层下拉 + 键盘导航）
     • ModelDropdown.tsx         → 模型三栏面板（供应商 | 厂商 | 模型）
     • ParametersDropdown.tsx    → 参数面板（枚举 / 数字 / 开关 / 高级）
     • SizeDropdown / CountDropdown → 数量面板

   状态全部由调用方持有 —— 本模块不存任何状态，只有纯函数和
   「打开菜单」的动作。
   ═══════════════════════════════════════════════════════════════════ */

(function (window) {
    'use strict';

    /* ── 图标（lucide-static v0.562.0，与输入栏同一份） ─────────────── */

    const ICONS = {
        chevron: '<path d="m6 9 6 6 6-6"/>',
        sparkles: '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a1 1 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a1 1 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a1 1 0 0 0-1.594-1.594L2.814 10.96a1 1 0 0 1 0-1.966l5.558-1.051a1 1 0 0 0 1.594-1.594l1.051-5.558z"/><path d="M20 2v4"/><path d="M22 4h-4"/><circle cx="4" cy="20" r="2"/>',
        check: '<path d="M20 6 9 17l-5-5"/>',
        settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0-.73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
        sliders: '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="1" x2="7" y1="14" y2="14"/><line x1="9" x2="15" y1="8" y2="8"/><line x1="17" x2="23" y1="16" y2="16"/>',
        dice: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91 0z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
        search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
        plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    };

    function svg(name, size, strokeWidth) {
        const px = size || 14;
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="' + (strokeWidth || 2) + '" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (ICONS[name] || '') + '</svg>';
    }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    /** Escape a value for use inside a CSS attribute selector. */
    function cssEscape(value) {
        const raw = String(value == null ? '' : value);
        if (window.CSS && typeof window.CSS.escape === 'function') {
            return window.CSS.escape(raw);
        }
        return raw.replace(/["\\]/g, '\\$&');
    }

    function apiConfig() { return window.MagpieApiConfig || null; }
    function modelConfig() { return window.MagpieModelConfig || null; }
    function vendorBrand() { return window.MagpieModelVendorBrand || null; }

    function toast(message, kind) {
        const config = apiConfig();
        if (config && typeof config.showToast === 'function') {
            config.showToast(message, kind);
            return;
        }
        if (window.console && console.warn) console.warn('[magpie] ' + message);
    }

    /* ── 厂商 / 型号小工具（OpenTu ModelDropdown） ───────────────────── */

    function modelNameOf(value) {
        const config = apiConfig();
        if (config && config.modelOptionName) return config.modelOptionName(value);
        const text = String(value || '');
        const index = text.indexOf('::');
        return index < 0 ? text : text.slice(index + 2);
    }

    /** The "<providerId>" half of a "<providerId>::<modelName>" option value. */
    function providerIdOf(value) {
        const text = String(value || '');
        const index = text.indexOf('::');
        return index < 0 ? '__default__' : text.slice(0, index);
    }

    function vendorOf(value) {
        const config = apiConfig();
        if (!config) return 'other';
        const vendor = config.modelVendor(modelNameOf(value));
        // `groupModelsByProvider` groups on the COLLAPSED vendor key.
        if (config.vendorGroupKey) return config.vendorGroupKey(vendor);
        return vendor;
    }

    function vendorLabel(vendor) {
        const brand = vendorBrand();
        if (brand) return brand.getDiscoveryVendorLabel(vendor);
        const config = apiConfig();
        return (config && config.modelVendorLabel) ? config.modelVendorLabel(vendor) : vendor;
    }

    function vendorMark(vendor, size) {
        const brand = vendorBrand();
        const config = apiConfig();
        if (brand && brand.modelVendorMarkSvg) return brand.modelVendorMarkSvg(vendor, size || 16);
        return (config && config.modelVendorMark) ? config.modelVendorMark(vendor, size || 16) : '';
    }

    /** A supplier's own uploaded icon, falling back to its vendor brand mark. */
    function providerIcon(providerId, vendor, size) {
        const config = apiConfig();
        const providers = (config && config.state ? config.state.providers : null) || [];
        const provider = providers.find((p) => p.id === providerId) || null;
        if (provider && provider.iconUrl) {
            return '<img src="' + esc(provider.iconUrl) + '" alt="" style="width:' +
                (size || 16) + 'px;height:' + (size || 16) + 'px;flex-shrink:0;object-fit:contain;">';
        }
        return vendorMark(vendor, size);
    }

    /** OpenTu shows `#shortCode` on the trigger (e.g. `#gpt25`). */
    function shortCodeOf(value, options) {
        const list = options || [];
        const option = list.find((opt) => opt.value === value);
        if (option && option.shortCode) return option.shortCode;
        const name = modelNameOf(value);
        const parts = String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
        if (!parts.length) return 'img';
        return parts.slice(0, 2).join('').slice(0, 10) || 'img';
    }

    /** OpenTu's `shortLabel || label` precedence for the row's visible name. */
    function displayLabelOf(option) {
        if (option.displayLabel) return option.displayLabel;
        if (option.shortLabel) return option.shortLabel;
        return modelNameOf(option.value);
    }

    /* ── KeyboardDropdown（浮层下拉，OpenTu KeyboardDropdown.tsx） ─────── */

    const dd = {
        node: null,
        trigger: null,
        onKey: null,
        options: [],
        highlighted: 0,
        open: false,
        // Optional custom panel (OpenTu ModelDropdown's 3-column board). When set
        // it owns its own rows, highlighting and key handling; `dd` still owns
        // positioning, outside-click dismissal and teardown.
        panel: null,

        isComposing(event) { return event.isComposing || event.keyCode === 229; },

        show(trigger, html, options, panel) {
            this.close();
            const node = document.createElement('div');
            node.className = 'aib-dd';
        // The dark skin is derived from the live theme so a menu opened at
        // any point of the shared composer's lifecycle gets the same skin.
        const dark = document.body.classList.contains('lightbox-open')
            && !!(trigger && trigger.closest && trigger.closest('#aibBar'));
        node.classList.toggle('aib-dd--lightbox-dark', dark);
            node.innerHTML = html;
            if (panel) {
                // The panel renders its own rows, so the flat option wiring below
                // would index the wrong elements — let it bind instead.
                this.panel = panel;
                if (panel.className) node.className += ' ' + panel.className;
                panel.mount(node, this);
            } else {
                // Each option owns one .aib-dd__item row, in the same order as the
                // `options` array, so mouse and keyboard share one code path.
                const rows = node.querySelectorAll('.aib-dd__item');
                (options || []).forEach((option, index) => {
                    const row = rows[index];
                    if (!row || !option.onSelect) return;
                    row.addEventListener('mouseenter', () => {
                        this.highlighted = index;
                        this.syncHighlight();
                    });
                    row.addEventListener('mousedown', (e) => e.preventDefault());
                    row.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const run = option.onSelect;
                        this.close();
                        run();
                    });
                });
            }
            document.body.appendChild(node);
            this.node = node;
            this.trigger = trigger;
            this.options = options || [];
            this.highlighted = this.options.findIndex((o) => o.selected);
            if (this.highlighted < 0) this.highlighted = 0;
            this.open = true;
            this.position();
            trigger.classList.add('aib-dd-trigger--open');
            this.syncHighlight();
            this.attachKeys();
            // Panels that need focus must wait until the node is live.
            if (this.panel && this.panel.afterMount) this.panel.afterMount(node);
        },

        position() {
            if (!this.node || !this.trigger) return;
            const rect = this.trigger.getBoundingClientRect();
            const padding = 12;
            const offset = 8;
            const spaceBelow = window.innerHeight - rect.bottom - padding - offset;
            const spaceAbove = rect.top - padding - offset;
            const placeAbove = spaceBelow < 260 && spaceAbove > spaceBelow;
            const maxHeight = Math.max(120, placeAbove ? spaceAbove : spaceBelow);

            this.node.style.maxHeight = maxHeight + 'px';
            // A custom panel ships its own width (the model dropdown needs
            // OpenTu's 600px three-column floor).
            if (!this.panel) {
                this.node.style.minWidth = Math.max(rect.width, 100) + 'px';
                if (this.node.classList.contains('aib-dd--wide')) {
                    this.node.style.minWidth = Math.max(rect.width, 320) + 'px';
                }
            } else {
                this.node.style.minWidth = '';
                this.node.style.maxWidth = '';
            }
            let left = rect.left;
            const width = this.node.offsetWidth;
            if (left + width > window.innerWidth - padding) left = window.innerWidth - padding - width;
            if (left < padding) left = padding;
            this.node.style.left = left + 'px';
            this.node.style.bottom = '';
            this.node.style.top = '';
            if (placeAbove) {
                this.node.style.bottom = (window.innerHeight - rect.top + offset) + 'px';
            } else {
                this.node.style.top = (rect.bottom + offset) + 'px';
            }
        },

        attachKeys() {
            this._onMove = (event) => {
                if (!this.open || this.isComposing(event)) return;
                if (event.key === 'Escape') { this.close(); return; }
                // A custom panel owns navigation + typing (it has a search box),
                // so give it first refusal on every key.
                if (this.panel && this.panel.onKey && this.panel.onKey(event)) return;
                if (!this.options.length) return;
                if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    this.highlighted = (this.highlighted + 1) % this.options.length;
                    this.syncHighlight();
                } else if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    this.highlighted = (this.highlighted - 1 + this.options.length) % this.options.length;
                    this.syncHighlight();
                } else if (event.key === 'Enter' || event.key === ' ' || event.key === 'Tab') {
                    const option = this.options[this.highlighted];
                    if (option && option.onSelect) {
                        event.preventDefault();
                        this.close();
                        option.onSelect();
                    }
                }
            };
            this._onReflow = () => { if (this.open) this.position(); };
            document.addEventListener('keydown', this._onMove, true);
            window.addEventListener('resize', this._onReflow);
            window.addEventListener('scroll', this._onReflow, true);
        },

        syncHighlight() {
            const items = this.node ? this.node.querySelectorAll('.aib-dd__item') : [];
            items.forEach((item, index) => {
                item.classList.toggle('aib-dd__item--highlighted', index === this.highlighted);
            });
            const active = items[this.highlighted];
            if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
        },

        syncTheme() {
            if (this.node && this.trigger) {
                const dark = document.body.classList.contains('lightbox-open')
                    && this.trigger.closest('#aibBar');
                this.node.classList.toggle('aib-dd--lightbox-dark', dark);
            }
        },

        close() {
            if (this._onMove) document.removeEventListener('keydown', this._onMove, true);
            if (this._onReflow) {
                window.removeEventListener('resize', this._onReflow);
                window.removeEventListener('scroll', this._onReflow, true);
            }
            this._onMove = null;
            this._onReflow = null;
            if (this.panel && this.panel.destroy) this.panel.destroy();
            this.panel = null;
            if (this.node) this.node.remove();
            if (this.trigger) this.trigger.classList.remove('aib-dd-trigger--open');
            this.node = null;
            this.trigger = null;
            this.open = false;
            this.options = [];
        },
    };

    /* ── ctx 读取器（兼容函数式和属性式两种 ctx） ────────────────────── */

    function read(ctx, key, fallback) {
        if (!ctx) return fallback;
        const value = ctx[key];
        if (typeof value === 'function') return value();
        return value === undefined ? fallback : value;
    }

    function ctxModel(ctx) { return read(ctx, 'model', '') || ''; }
    function ctxOptions(ctx) { return read(ctx, 'options', []) || []; }
    function ctxParams(ctx) { return read(ctx, 'params', {}) || {}; }
    function ctxCount(ctx) { return Number(read(ctx, 'count', 1)) || 1; }
    function ctxType(ctx) { return read(ctx, 'type', 'image') || 'image'; }
    function ctxAdvancedOpen(ctx) { return !!read(ctx, 'advancedOpen', false); }

    /* ── 模型兼容参数（OpenTu model-config.ts） ───────────────────────── */

    /**
     * 选项值（``渠道 id::型号名``）→ **纯型号 id**（``gpt-image-2``）。
     *
     * 型号目录（``model-catalog.js``）只认纯型号 id —— 拿
     * ``provider-xxx::gpt-image-2`` 去查会查不到，于是参数列表会是空的
     * （参数按钮点开一片空白）。所以查目录前**必须**先把渠道前缀去掉。
     */
    function paramModelId(value) {
        const config = apiConfig();
        if (config && typeof config.decodeChannelModel === 'function') {
            const decoded = config.decodeChannelModel(value);
            if (decoded && decoded.model) return decoded.model;
        }
        // 没有 api-config 时退回自己切（``::`` 是渠道分隔符）。
        return modelNameOf(value);
    }

    /** 该型号支持哪些生成参数（比例 / 分辨率 / 画质 / 种子 …）。 */
    function compatibleParams(modelId) {
        const cfg = modelConfig();
        if (!cfg || !modelId) return [];
        const id = paramModelId(modelId);
        if (!id) return [];
        try {
            return cfg.getCompatibleParams(id) || [];
        } catch (err) {
            return [];
        }
    }

    /** 参数默认值（每个参数自己的 ``defaultValue``）。 */
    function paramDefaults(params) {
        const out = {};
        (params || []).forEach((param) => {
            if (param.defaultValue !== undefined) out[param.id] = param.defaultValue;
        });
        return out;
    }

    /**
     * OpenTu ``isGPTImage26ParamVisible``
     * （gpt-image-26-request.ts:32-45）——GPT Image 2.6 的参数随输出类型
     * 联动：
     *
     * - ``resolution`` 只在静态输出时可见；
     * - ``frame_count`` 只在参数 GIF 时可见；
     * - ``svg_model`` 只在 SVG 时可见；
     * - SVG 隐藏图片选项（画质 / 背景 / 审核 / 用户标识）；
     * - GIF / SVG 隐藏静态编码选项（输出格式 / 压缩质量 / 参考图保真度）；
     * - ``output_compression`` 只在 JPEG / WebP 时可见。
     */
    function isGPTImage26ParamVisible(paramId, params) {
        const output = (params && params.gpt_image_26_output) || 'auto';
        if (paramId === 'resolution') return output === 'auto';
        if (paramId === 'frame_count') return output === 'gif_official';
        if (paramId === 'svg_model') return output === 'svg';
        const imageOptions = ['quality', 'background', 'moderation', 'user'];
        if (imageOptions.indexOf(paramId) >= 0 && output === 'svg') return false;
        const rasterOptions = ['output_format', 'output_compression',
            'input_fidelity'];
        if (rasterOptions.indexOf(paramId) >= 0 && output !== 'auto') return false;
        if (paramId === 'output_compression') {
            const format = params && params.output_format;
            return format === 'jpeg' || format === 'webp';
        }
        return true;
    }

    /** 当前型号的**可见**参数：基础参数在前，高级参数在「高级功能」打开后追加。 */
    function visibleParams(ctx) {
        const all = compatibleParams(ctxModel(ctx));
        const filtered = isGPTImage26Model(ctxModel(ctx))
            ? all.filter((param) => isGPTImage26ParamVisible(
                param.id, ctxParams(ctx) || {}))
            : all;
        const basic = filtered.filter((param) => !param.advanced);
        if (!ctxAdvancedOpen(ctx)) return basic;
        return basic.concat(filtered.filter((param) => param.advanced));
    }

    function isGPTImage26Model(modelId) {
        const cfg = modelConfig();
        if (!cfg || !cfg.isGPTImage26ModelId) return false;
        try {
            return !!cfg.isGPTImage26ModelId(paramModelId(modelId));
        } catch (err) {
            return false;
        }
    }

    function paramHasAdvanced(ctx) {
        return compatibleParams(ctxModel(ctx)).some((param) => param.advanced);
    }

    /**
     * OpenTu `getCompactEnumSummaryLabel`（ParametersDropdown.tsx:37-63）——
     * 触发器上显示每个已选参数的紧凑写法。
     */
    function compactEnumLabel(paramId, value, label) {
        if (paramId === 'size') return String(label).split('(')[0].trim();
        if (paramId === 'duration') return value + 's';
        if (paramId === 'klingAction2') return value === 'image2video' ? '图生' : '文生';
        if (paramId === 'mode') return value;
        if (paramId === 'prompt_enhancement') return value === 'true' ? '增强开' : '增强关';
        return label;
    }

    /** 触发器上显示的参数摘要（逗号分隔）。 */
    function paramSummaryLabel(ctx) {
        const params = visibleParams(ctx);
        if (!params.length) return '参数';
        const values = ctxParams(ctx);
        const parts = [];
        params.forEach((param) => {
            const value = values[param.id];
            if (!value) return;
            if (param.control === 'multiselect') {
                try {
                    const list = JSON.parse(value);
                    if (Array.isArray(list)) {
                        const labels = (param.options || [])
                            .filter((option) => list.indexOf(option.value) >= 0)
                            .map((option) => option.label);
                        if (labels.length) parts.push(labels.join('/'));
                    }
                } catch (err) { /* 草稿不完整，忽略 */ }
            } else if (param.valueType === 'enum') {
                const option = (param.options || []).find((o) => o.value === value);
                if (option) parts.push(compactEnumLabel(param.id, value, option.label));
            } else {
                const shown = String(value).length > 10
                    ? String(value).slice(0, 10) + '…' : String(value);
                parts.push((param.shortLabel || param.label) + ':' + shown);
            }
        });
        return parts.length ? parts.join(', ') : '配置参数';
    }

    /** 数字种子参数可以掷骰子（OpenTu ParametersDropdown.tsx:65-69）。 */
    function isRandomizableSeedParam(param) {
        return param.valueType === 'number' &&
            String(param.id).toLowerCase().indexOf('seed') >= 0;
    }

    function randomParamValue(param) {
        const min = Number.isFinite(param.min) ? param.min : 0;
        const max = Number.isFinite(param.max) ? param.max : 2147483647;
        const lower = Math.min(min, max);
        const upper = Math.max(min, max);
        if (param.integer !== false) {
            return String(Math.floor(Math.random() * (upper - lower + 1)) + lower);
        }
        const step = Number.isFinite(param.step) && param.step ? param.step : 1;
        const steps = Math.floor((upper - lower) / step);
        return String(lower + Math.floor(Math.random() * (steps + 1)) * step);
    }

    /* ── 触发按钮 ────────────────────────────────────────────────────── */

    /**
     * 通用下拉触发器（OpenTu KeyboardDropdown 的 trigger）。
     *
     * ``openState`` 打开时给按钮加上 ``aib-dd-trigger--open`` —— 输入栏
     * 在「生成中」时用它把按钮压暗。
     */
    function triggerButton(id, iconName, label, extraClass, openState) {
        return '<button class="aib-dd-trigger ' + (extraClass || '') +
            (openState ? ' aib-dd-trigger--open' : '') +
            '" id="' + id + '" type="button">' +
            (iconName ? '<span class="aib-dd-trigger__icon-prefix">' + svg(iconName, 14) + '</span>' : '') +
            '<span class="aib-dd-trigger__label">' + esc(label) + '</span>' +
            '<span class="aib-dd-trigger__chevron">' + svg('chevron', 14) + '</span>' +
            '</button>';
    }

    /**
     * 模型触发器 —— OpenTu 的 ``model-dropdown__trigger--minimal``：
     * 厂商图标 + 橙色 ``#`` + 短代号 + 箭头。
     */
    function modelTriggerHtml(ctx, triggerId) {
        const options = ctxOptions(ctx);
        const model = ctxModel(ctx);
        const selected = options.find((opt) => opt.value === model) || null;
        const hasModel = !!selected;
        // 「未配置」= 供应商还没配地址 / Key。
        const ready = read(ctx, 'ready', true);
        const code = hasModel ? shortCodeOf(model, options) : (ready ? '选择模型' : '未配置');
        const vendor = hasModel ? vendorOf(model) : null;
        const label = hasModel ? modelNameOf(model) : (ready ? '选择模型' : '未配置');
        const providerId = hasModel ? providerIdOf(model) : null;
        const disabled = read(ctx, 'disabled', false) ? ' disabled' : '';
        return '<button class="model-dropdown__trigger model-dropdown__trigger--minimal" ' +
            'id="' + esc(triggerId || 'bcModelBtn') + '" type="button" aria-haspopup="listbox"' +
            disabled +
            ' aria-label="' + esc(label) + ' (↑↓ Tab)">' +
            (hasModel ? '<span class="model-dropdown__trigger-source-icon">' +
                providerIcon(providerId, vendor, 15) + '</span>' : '') +
            (hasModel
                ? '<span class="model-dropdown__at">#</span>' +
                  '<span class="model-dropdown__code">' + esc(code) + '</span>'
                : '<span class="model-dropdown__code">' + esc(code) + '</span>') +
            '<span class="model-dropdown__chevron">' + svg('chevron', 14) + '</span>' +
            '</button>';
    }

    /** 参数触发器 —— 显示当前参数摘要。 */
    function paramTriggerHtml(ctx, triggerId) {
        return triggerButton(triggerId || 'bcParamBtn', null, paramSummaryLabel(ctx),
            'aib-dd-trigger--param', read(ctx, 'disabled', false));
    }

    /** 数量触发器 —— 显示「N 个」。 */
    function countTriggerHtml(ctx, triggerId) {
        return triggerButton(triggerId || 'bcCountBtn', null, ctxCount(ctx) + ' 个',
            'aib-dd-trigger--count', read(ctx, 'disabled', false));
    }

    /* ── 模型菜单（OpenTu ModelDropdown.tsx） ─────────────────────────── */

    /**
     * 三栏模型面板：供应商 | 厂商 | 模型。
     *
     * 打开时落在**当前型号**所在的供应商 / 厂商上 —— 重新打开就能回到
     * 用户上次待的地方，而不是每次都跳到第一个厂商（OpenAI）。
     */
    function openModelMenu(trigger, ctx) {
        const config = apiConfig();
        if (!config) return;

        const type = ctxType(ctx);
        const typeLabel = type === 'agent' ? '文本' : '图片';
        const header = type === 'agent' ? '选择文本模型 (↑↓ Tab)' : '选择模型 (↑↓ Tab)';
        const providers = (config.state || {}).providers || [];

        const options = ctxOptions(ctx);
        const model = ctxModel(ctx);

        const searchByValue = (query) => {
            const q = String(query || '').trim().toLowerCase();
            if (!q) return options;
            const norm = (text) => String(text || '').toLowerCase().replace(/[\s\-_.:/]+/g, '');
            const nq = norm(q);
            return options.filter((opt) => {
                const name = modelNameOf(opt.value);
                return norm(name).includes(nq)
                    || String(name || '').toLowerCase().includes(q)
                    || norm(vendorLabel(vendorOf(opt.value))).includes(nq);
            });
        };

        if (!options.length) {
            dd.show(trigger,
                '<div class="model-dropdown__toolbar">' +
                '<div class="model-dropdown__toolbar-title">' + esc(header) + '</div></div>' +
                '<div class="model-dropdown__empty">没有可用的「' + esc(typeLabel) + '」模型</div>', []);
            return;
        }

        let activeProviderId = null;
        let activeVendor = null;
        let query = '';
        // `-1` = 还没定位 —— 第一次 paint() 把高亮放到当前型号那一行。
        let highlighted = -1;

        const shell =
            '<div class="model-dropdown__toolbar">' +
            '<div class="model-dropdown__toolbar-title">' + esc(header) + '</div>' +
            '<div class="model-dropdown__search">' +
            '<div class="model-dropdown__search-input-wrapper">' +
            '<span class="model-dropdown__search-icon">' + svg('search', 14) + '</span>' +
            '<input type="text" class="model-dropdown__search-input" ' +
            'placeholder="搜索模型名 / 展示名 / 供应商">' +
            '</div></div></div>' +
            '<div class="model-dropdown__panel"></div>';

        const panel = {
            className: 'model-dropdown__menu--panel',

            mount(node, menuCtx) {
                const input = node.querySelector('.model-dropdown__search-input');
                const host = node.querySelector('.model-dropdown__panel');

                const visibleOptions = () => searchByValue(query);

                const groupsFor = (list) => {
                    if (config.groupModelsByProvider) {
                        return config.groupModelsByProvider(list, providers)
                            .filter((group) => group.vendorCategories.length);
                    }
                    // 兜底：一个供应商一栏，不拆厂商。
                    const map = new Map();
                    list.forEach((opt) => {
                        const p = config.providerForModel(opt.value);
                        const id = (p && p.id) || '__default__';
                        if (!map.has(id)) map.set(id, []);
                        map.get(id).push(opt);
                    });
                    return Array.from(map.entries()).map(([id, list]) => ({
                        providerId: id,
                        providerName: (config.providerForModel(list[0].value) || {}).name || id,
                        vendorCategories: [{
                            vendor: vendorOf(list[0].value),
                            label: vendorLabel(vendorOf(list[0].value)),
                            models: list,
                        }],
                        totalCount: list.length,
                    }));
                };

                const paint = () => {
                    const list = visibleOptions();
                    const searching = !!query.trim();
                    let groups = groupsFor(list);
                    if (!groups.length) groups = [];

                    const selectedVendor = model ? vendorOf(model) : null;

                    if (!activeProviderId || !groups.some((g) => g.providerId === activeProviderId)) {
                        const selectedProvider = config.providerForModel(model);
                        activeProviderId = (selectedProvider && selectedProvider.id) ||
                            (groups.length ? groups[0].providerId : null);
                    }
                    if (searching) activeProviderId = activeProviderId || (groups[0] && groups[0].providerId);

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

                    let html = '<div class="vendor-tab-panel vendor-tab-panel--compact' +
                        (hasMiddle ? ' vendor-tab-panel--three-col' : '') + '">';

                    // 第 1 栏 —— 供应商（搜索时隐藏，跟 OpenTu 一致）。
                    if (!searching) {
                        html += '<div class="vendor-tab-panel__tabs"><div class="vendor-tab-panel__tabs-list">';
                        groups.forEach((g) => {
                            const active = g.providerId === activeProviderId;
                            html += '<button class="vendor-tab-panel__tab' + (active ? ' vendor-tab-panel__tab--active' : '') +
                                '" data-aib-provider="' + esc(g.providerId) + '" type="button">' +
                                '<span class="vendor-tab-panel__tab-icon">' + providerIcon(
                                    g.providerId,
                                    (g.vendorCategories[0] || {}).vendor || 'other', 16) + '</span>' +
                                '<span class="vendor-tab-panel__tab-label">' + esc(g.providerName) + '</span>' +
                                '<span class="vendor-tab-panel__tab-count">' + g.totalCount + '</span>' +
                                '</button>';
                        });
                        html += '</div><div class="vendor-tab-panel__tabs-footer">' +
                            '<button class="model-dropdown__provider-action" type="button" data-aib-open-config>' +
                            svg('plus', 16) + '<span>新增供应商</span></button>' +
                            '</div></div>';
                    }

                    // 第 2 栏 —— 当前供应商下的厂商分类。
                    if (hasMiddle) {
                        html += '<div class="vendor-tab-panel__middle-tabs">';
                        group.vendorCategories.forEach((c) => {
                            const active = c.vendor === activeVendor;
                            html += '<button class="vendor-tab-panel__tab' + (active ? ' vendor-tab-panel__tab--active' : '') +
                                '" data-aib-vendor="' + esc(c.vendor) + '" type="button">' +
                                '<span class="vendor-tab-panel__tab-icon">' + vendorMark(c.vendor, 14) + '</span>' +
                                '<span class="vendor-tab-panel__tab-label">' + esc(c.label) + '</span>' +
                                '<span class="vendor-tab-panel__tab-count">' + c.models.length + '</span>' +
                                '</button>';
                        });
                        html += '</div>';
                    }

                    // 第 3 栏 —— 型号。
                    html += '<div class="vendor-tab-panel__content"><div class="model-dropdown__list-pane">' +
                        '<div class="model-dropdown__list">';
                    if (!rows.length) {
                        html += '<div class="model-dropdown__empty"><div role="status">' +
                            (searching ? '未找到匹配的模型' : '暂无可用的' + esc(typeLabel) + '模型') +
                            '</div></div>';
                    } else {
                        rows.forEach((opt, index) => {
                            const ready = config.isModelReady(opt.value);
                            const active = opt.value === model;
                            const vendor = vendorOf(opt.value);
                            html += '<div class="model-dropdown__item' +
                                (active ? ' model-dropdown__item--selected' : '') +
                                (index === highlighted ? ' model-dropdown__item--highlighted' : '') +
                                '" data-aib-model="' + esc(opt.value) + '" data-aib-index="' + index + '" ' +
                                'role="option" aria-selected="' + (active ? 'true' : 'false') + '">' +
                                '<div class="model-dropdown__item-content">' +
                                '<div class="model-dropdown__item-name">' +
                                '<span class="model-dropdown__item-source-icon">' + vendorMark(vendor, 16) + '</span>' +
                                '<span class="model-dropdown__item-code">#' + esc(shortCodeOf(opt.value, options)) + '</span>' +
                                '<span class="model-dropdown__item-label">' +
                                esc(displayLabelOf(opt)) + '</span>' +
                                (searching
                                    ? '<span class="model-dropdown__item-group-tag">' +
                                      esc(vendorLabel(vendor)) + '</span>'
                                    : '') +
                                (opt.isNew
                                    ? '<span class="model-dropdown__item-new">NEW</span>'
                                    : '') +
                                (opt.priceSummary
                                    ? '<span class="model-dropdown__item-price" title="' +
                                      esc(opt.priceDetail || opt.priceSummary) + '">' +
                                      esc(opt.priceSummary) + '</span>'
                                    : '') +
                                (ready ? '' : '<span class="model-dropdown__badge">缺少密钥</span>') +
                                '</div>' +
                                (opt.description
                                    ? '<div class="model-dropdown__item-desc" title="' +
                                      esc(opt.description) + '">' + esc(opt.description) + '</div>'
                                    : (displayLabelOf(opt) !== modelNameOf(opt.value)
                                        ? '<div class="model-dropdown__item-desc">' +
                                          esc(modelNameOf(opt.value)) + '</div>'
                                        : '')) +
                                '</div>' +
                                (active ? '<span class="model-dropdown__item-check">' + svg('check', 16) + '</span>' : '') +
                                '</div>';
                        });
                    }
                    html += '</div></div></div></div>';
                    host.innerHTML = html;

                    // 只有行集合变了才把高亮重新落到当前型号上 ——
                    // 否则 paint() 会把用户用 ↑↓ 移动的高亮抢回去。
                    const valid = highlighted >= 0 && highlighted < rows.length;
                    if (!valid) {
                        const idx = rows.findIndex((opt) => opt.value === model);
                        highlighted = idx >= 0 ? idx : 0;
                    }
                    host.querySelectorAll('.model-dropdown__item').forEach((el, i) => {
                        el.classList.toggle('model-dropdown__item--highlighted', i === highlighted);
                    });

                    host.querySelectorAll('[data-aib-provider]').forEach((btn) => {
                        btn.addEventListener('mousedown', (e) => e.preventDefault());
                        btn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            activeProviderId = btn.dataset.aibProvider;
                            activeVendor = null;
                            highlighted = -1;
                            paint();
                        });
                    });
                    host.querySelectorAll('[data-aib-vendor]').forEach((btn) => {
                        btn.addEventListener('mousedown', (e) => e.preventDefault());
                        btn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            activeVendor = btn.dataset.aibVendor;
                            highlighted = -1;
                            paint();
                        });
                    });
                    host.querySelectorAll('[data-aib-model]').forEach((row) => {
                        row.addEventListener('mouseenter', () => {
                            highlighted = Number(row.dataset.aibIndex);
                            host.querySelectorAll('.model-dropdown__item').forEach((el) =>
                                el.classList.remove('model-dropdown__item--highlighted'));
                            row.classList.add('model-dropdown__item--highlighted');
                        });
                        row.addEventListener('mousedown', (e) => e.preventDefault());
                        row.addEventListener('click', (e) => {
                            e.stopPropagation();
                            const value = row.dataset.aibModel;
                            menuCtx.close();
                            pickModel(value, ctx);
                        });
                    });
                    const addBtn = node.querySelector('[data-aib-open-config]');
                    if (addBtn) {
                        addBtn.addEventListener('mousedown', (e) => e.preventDefault());
                        addBtn.addEventListener('click', (e) => {
                            e.stopPropagation();
                            menuCtx.close();
                            openConfig();
                        });
                    }
                };

                const currentRows = () => {
                    const list = searchByValue(query);
                    if (query.trim()) return list;
                    const group = groupsFor(list).find((g) => g.providerId === activeProviderId);
                    if (!group) return [];
                    const cat = group.vendorCategories.find((c) => c.vendor === activeVendor);
                    return (cat || {}).models || [];
                };

                if (input) {
                    input.addEventListener('input', () => {
                        query = input.value;
                        highlighted = 0;
                        paint();
                    });
                    input.addEventListener('keydown', (e) => {
                        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                            e.preventDefault();
                            const rows = currentRows();
                            if (!rows.length) return;
                            highlighted = (highlighted + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
                            paint();
                            const active = host.querySelector('.model-dropdown__item--highlighted');
                            if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
                        } else if (e.key === 'Enter') {
                            e.preventDefault();
                            const rows = currentRows();
                            const target = rows[highlighted];
                            if (target) { menuCtx.close(); pickModel(target.value, ctx); }
                        }
                    });
                }

                paint();
            },

            afterMount(node) {
                const input = node.querySelector('.model-dropdown__search-input');
                if (input) input.focus();
            },

            onKey(event) {
                // 输入 Anywhere 都路由到搜索框。
                if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
                    const input = dd.node && dd.node.querySelector('.model-dropdown__search-input');
                    if (input && document.activeElement !== input) {
                        input.focus();
                        return false;
                    }
                }
                return false;
            },
        };

        dd.show(trigger, shell, [], panel);
    }

    /**
     * 选中一个型号。
     *
     * 凭据闸门（OpenTu ``use-config-store.ts``）：供应商没配 Key 的型号
     * 不能直接用 —— 提示一句，并把配置面板开到对应供应商。
     */
    function pickModel(value, ctx) {
        const config = apiConfig();
        if (!config) return;
        if (!config.isModelReady(value)) {
            toast('该供应商尚未配置 API Key', 'warn');
            const provider = config.providerForModel(value);
            openConfig(provider && provider.id);
            return;
        }
        if (typeof ctx.onModel === 'function') ctx.onModel(value);
    }

    function openConfig(providerId) {
        const config = apiConfig();
        if (!config) return;
        if (providerId && typeof config.openForProvider === 'function') {
            config.openForProvider(providerId);
            return;
        }
        if (typeof config.open === 'function') config.open();
    }

    /* ── 参数菜单（OpenTu ParametersDropdown.tsx） ────────────────────── */

    function openParamMenu(trigger, ctx) {
        const allParams = compatibleParams(ctxModel(ctx));
        if (!allParams.length) return;

        // 每个参数先落一遍它自己的默认值（第一次看到它的时候）。
        if (typeof ctx.ensureDefaults === 'function') ctx.ensureDefaults();

        const nav = { param: 0, option: 0 };

        const shell = '<div class="parameters-dropdown__header">' +
            svg('settings', 14) + '<span>设置生成参数 (↑↓←→ Tab)</span></div>' +
            '<div class="parameters-dropdown__sections" data-pd-sections></div>';

        function sectionHtml() {
            const params = visibleParams(ctx);
            const hasAdvanced = paramHasAdvanced(ctx);
            let html = params.map((param, paramIndex) => {
                const current = ctxParams(ctx)[param.id] || '';
                // 「高级功能」分隔线骑在第一个高级参数上面。
                const firstAdvanced = param.advanced && !(params[paramIndex - 1] || {}).advanced;
                let out = '';
                if (firstAdvanced) out += advancedToggleHtml(hasAdvanced);
                out += '<div class="parameters-dropdown__section' +
                    (paramIndex === nav.param ? ' parameters-dropdown__section--highlighted' : '') +
                    '" data-pd-param="' + esc(param.id) + '" data-pd-index="' + paramIndex + '">';
                out += '<div class="parameters-dropdown__section-title">' + esc(param.label) + '</div>';
                if (param.description) {
                    out += '<div class="parameters-dropdown__section-description">' +
                        esc(param.description) + '</div>';
                }
                out += paramControlHtml(param, current, nav);
                out += '</div>';
                return out;
            }).join('');
            if (hasAdvanced && !ctxAdvancedOpen(ctx)) html += advancedToggleHtml(true);
            return html;
        }

        function advancedToggleHtml() {
            return '<div class="parameters-dropdown__advanced-toggle">' +
                '<div class="parameters-dropdown__advanced-label">' +
                svg('sliders', 14) + '<span>高级功能</span></div>' +
                '<label class="parameters-dropdown__switch">' +
                '<input type="checkbox" data-pd-advanced' + (ctxAdvancedOpen(ctx) ? ' checked' : '') + '>' +
                '<span class="parameters-dropdown__switch-track"></span>' +
                '</label></div>';
        }

        function paramControlHtml(param, current, state) {
            const id = esc(param.id);
            if (param.control === 'file') {
                return '<input class="parameters-dropdown__field-input" type="text" ' +
                    'aria-label="' + esc(param.label) + '" data-pd-input="' + id + '" value="' +
                    esc(current) + '" placeholder="' + esc(param.label) + '">';
            }
            if (param.control === 'textarea') {
                return '<textarea class="parameters-dropdown__field-input" rows="4" ' +
                    'aria-label="' + esc(param.label) + '" data-pd-input="' + id + '">' +
                    esc(current) + '</textarea>';
            }
            if (param.control === 'select' || param.control === 'multiselect') {
                return '<select class="parameters-dropdown__field-input" ' +
                    (param.control === 'multiselect' ? 'multiple' : '') +
                    ' aria-label="' + esc(param.label) + '" data-pd-select="' + id + '">' +
                    (param.control === 'multiselect' ? '' :
                        '<option value="">' + ((param.options || []).length ? '请选择' : '当前渠道暂无已完成资源') + '</option>') +
                    (param.options || []).map((o) =>
                        '<option value="' + esc(o.value) + '"' + (o.value === current ? ' selected' : '') +
                        '>' + esc(o.label) + '</option>').join('') +
                    '</select>';
            }
            if (param.control === 'switch' && param.defaultValue === undefined) {
                // 三态：默认 / 关闭 / 开启。
                return '<div class="parameters-dropdown__options parameters-dropdown__options--three-state" ' +
                    'role="group" aria-label="' + esc(param.label) + '">' +
                    [{ value: '', label: '默认' }, { value: 'false', label: '关闭' }, { value: 'true', label: '开启' }]
                        .map((option) => '<button type="button" class="parameters-dropdown__option' +
                            ((current || '') === option.value ? ' parameters-dropdown__option--selected' : '') +
                            '" data-pd-value="' + esc(option.value) + '" data-pd-for="' + id + '">' +
                            '<span class="parameters-dropdown__option-label">' + option.label + '</span></button>')
                        .join('') + '</div>';
            }
            if (param.control === 'switch') {
                return '<div class="parameters-dropdown__switch-row">' +
                    '<span class="parameters-dropdown__switch-state">' +
                    (current === 'true' ? '开启' : '关闭') + '</span>' +
                    '<label class="parameters-dropdown__switch"><input type="checkbox" data-pd-switch="' +
                    id + '"' + (current === 'true' ? ' checked' : '') + '>' +
                    '<span class="parameters-dropdown__switch-track"></span></label></div>';
            }
            if (param.valueType === 'enum') {
                return '<div class="parameters-dropdown__options">' +
                    (param.options || []).map((option, optionIndex) => {
                        const selected = current === option.value;
                        const highlighted = state.param === paramIndexOf(param.id) &&
                            optionIndex === state.option;
                        return '<button type="button" class="parameters-dropdown__option' +
                            (selected ? ' parameters-dropdown__option--selected' : '') +
                            (highlighted ? ' parameters-dropdown__option--highlighted' : '') +
                            '" data-pd-value="' + esc(option.value) + '" data-pd-for="' + id +
                            '" data-pd-check="' + id + '">' +
                            '<span class="parameters-dropdown__option-label">' +
                            esc(String(option.label).split('(')[0].trim()) + '</span>' +
                            (selected ? svg('check', 12) : '') + '</button>';
                    }).join('') + '</div>';
            }
            const rollable = isRandomizableSeedParam(param);
            return '<div class="parameters-dropdown__field' +
                (rollable ? ' parameters-dropdown__field--with-action' : '') + '">' +
                '<input class="parameters-dropdown__field-input" type="' +
                (param.valueType === 'number' ? 'number' : 'text') + '" ' +
                'aria-label="' + esc(param.label) + '" data-pd-input="' + id + '" ' +
                'value="' + esc(current) + '" ' +
                'placeholder="' + esc(param.advanced ? param.label : (param.description || param.label)) + '"' +
                (param.valueType === 'number' && param.min != null ? ' min="' + esc(param.min) + '"' : '') +
                (param.valueType === 'number' && param.max != null ? ' max="' + esc(param.max) + '"' : '') +
                (param.valueType === 'number' && param.step != null ? ' step="' + esc(param.step) + '"' : '') +
                '>' +
                (rollable ? '<button type="button" class="parameters-dropdown__field-action" ' +
                    'data-pd-random="' + id + '" title="随机生成种子">' + svg('dice', 14) + '</button>' : '') +
                '</div>';
        }

        function paramIndexOf(paramId) {
            return visibleParams(ctx).findIndex((p) => p.id === paramId);
        }

        const panel = {
            className: 'aib-dd--params',

            mount(node) {
                const sections = node.querySelector('[data-pd-sections]');
                // 每次 hover 都重建整个面板会把用户正要点的按钮换掉：
                // mouseover → paint() → innerHTML = ... 在 mousedown 和
                // mouseup 之间把节点换掉了，点根本落不下去。
                // OpenTu 保持 DOM 节点不变，只切换高亮 class —— 这里一样。
                let renderedKey = '';

                const structureKey = () => visibleParams(ctx)
                    .map((param) => param.id + '|' + (param.options || []).length + '|' +
                        (param.advanced ? 'a' : '-'))
                    .join(',') + '|' + (ctxAdvancedOpen(ctx) ? 'open' : 'closed');

                const paintHighlights = () => {
                    const params = visibleParams(ctx);
                    const activeParam = params[nav.param];
                    const activeId = activeParam ? activeParam.id : '';
                    sections.querySelectorAll('[data-pd-param]').forEach((section) => {
                        const index = Number(section.dataset.pdIndex);
                        section.classList.toggle(
                            'parameters-dropdown__section--highlighted', index === nav.param);
                        const optionNodes = section.querySelectorAll('.parameters-dropdown__option');
                        optionNodes.forEach((optionNode, optionIndex) => {
                            const isActive = section.dataset.pdParam === activeId &&
                                optionIndex === nav.option;
                            optionNode.classList.toggle(
                                'parameters-dropdown__option--highlighted', isActive);
                        });
                    });
                };

                const paintValues = () => {
                    const values = ctxParams(ctx);
                    visibleParams(ctx).forEach((param) => {
                        const current = values[param.id];
                        const section = sections.querySelector(
                            '[data-pd-param="' + cssEscape(param.id) + '"]');
                        if (!section) return;
                        section.querySelectorAll('[data-pd-value]').forEach((optionNode) => {
                            const isSelected = optionNode.dataset.pdValue === String(current == null ? '' : current);
                            optionNode.classList.toggle(
                                'parameters-dropdown__option--selected', isSelected);
                            // 只有枚举选项带对勾（三态开关没有图标）。
                            if (!optionNode.dataset.pdCheck) return;
                            const check = optionNode.querySelector('svg');
                            if (isSelected && !check) {
                                optionNode.insertAdjacentHTML('beforeend', svg('check', 12));
                            } else if (!isSelected && check) {
                                check.parentNode.removeChild(check);
                            }
                        });
                        const field = section.querySelector('[data-pd-input]');
                        if (field && field !== document.activeElement) {
                            const next = String(current == null ? '' : current);
                            if (field.value !== next) field.value = next;
                        }
                        const toggle = section.querySelector('[data-pd-switch]');
                        if (toggle) toggle.checked = current === 'true';
                        const switchState = section.querySelector('.parameters-dropdown__switch-state');
                        if (switchState) {
                            switchState.textContent = current === 'true' ? '开启' : '关闭';
                        }
                    });
                };

                const paint = () => {
                    const key = structureKey();
                    if (key !== renderedKey) {
                        renderedKey = key;
                        sections.innerHTML = sectionHtml();
                        return;
                    }
                    paintHighlights();
                    paintValues();
                };

                const moveHighlight = () => {
                    const params = visibleParams(ctx);
                    if (!params.length) return;
                    nav.param = (nav.param + params.length) % params.length;
                    const param = params[nav.param];
                    const options = param.options || [];
                    const current = ctxParams(ctx)[param.id];
                    const found = options.findIndex((o) => o.value === current);
                    nav.option = found >= 0 ? found : 0;
                    paint();
                };

                const moveOption = (delta) => {
                    const params = visibleParams(ctx);
                    const param = params[nav.param];
                    if (!param) return;
                    const count = (param.options || []).length;
                    if (!count) return;
                    nav.option = (nav.option + delta + count) % count;
                    paint();
                };

                node.addEventListener('mouseover', (event) => {
                    const section = event.target.closest('[data-pd-param]');
                    if (section) {
                        nav.param = Number(section.dataset.pdIndex);
                        const param = visibleParams(ctx)[nav.param];
                        const options = (param && param.options) || [];
                        const current = param ? ctxParams(ctx)[param.id] : '';
                        const found = options.findIndex((o) => o.value === current);
                        nav.option = found >= 0 ? found : 0;
                        paint();
                        return;
                    }
                    const option = event.target.closest('.parameters-dropdown__option');
                    if (option) {
                        const siblings = Array.prototype.slice.call(
                            option.parentNode.querySelectorAll('.parameters-dropdown__option'));
                        const siblingsIdx = siblings.indexOf(option);
                        if (siblingsIdx >= 0) { nav.option = siblingsIdx; paint(); }
                    }
                });

                node.addEventListener('mousedown', (event) => {
                    // 别把焦点从输入框抢走；字段自己会处理焦点。
                    const tag = (event.target.tagName || '').toLowerCase();
                    const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
                    if (!isField) event.preventDefault();
                });

                node.addEventListener('click', (event) => {
                    const valueBtn = event.target.closest('[data-pd-value]');
                    if (valueBtn) {
                        setParam(ctx, valueBtn.dataset.pdFor, valueBtn.dataset.pdValue);
                        return;
                    }
                    const randomBtn = event.target.closest('[data-pd-random]');
                    if (randomBtn) {
                        const param = compatibleParams(ctxModel(ctx))
                            .find((p) => p.id === randomBtn.dataset.pdRandom);
                        if (param) {
                            setParam(ctx, param.id, randomParamValue(param), { keepOpen: true });
                        }
                    }
                });

                node.addEventListener('input', (event) => {
                    const field = event.target.closest('[data-pd-input]');
                    if (field) setParam(ctx, field.dataset.pdInput, field.value, { keepOpen: true });
                });
                node.addEventListener('change', (event) => {
                    const select = event.target.closest('[data-pd-select]');
                    if (select) {
                        const param = compatibleParams(ctxModel(ctx))
                            .find((p) => p.id === select.dataset.pdSelect);
                        const value = param && param.control === 'multiselect'
                            ? JSON.stringify(Array.prototype.slice.call(select.selectedOptions)
                                .map((o) => o.value))
                            : select.value;
                        setParam(ctx, select.dataset.pdSelect, value, { keepOpen: true });
                        return;
                    }
                    const toggle = event.target.closest('[data-pd-advanced]');
                    if (toggle) {
                        if (typeof ctx.setAdvancedOpen === 'function') {
                            ctx.setAdvancedOpen(toggle.checked);
                        }
                        // 关掉「高级功能」时清掉高级参数的值（OpenTu ts:330-337）。
                        if (!toggle.checked) {
                            compatibleParams(ctxModel(ctx)).filter((p) => p.advanced)
                                .forEach((p) => {
                                    if (typeof ctx.clearParam === 'function') ctx.clearParam(p.id);
                                });
                        }
                        if (typeof ctx.onRerender === 'function') ctx.onRerender();
                        paint();
                        return;
                    }
                    const sw = event.target.closest('[data-pd-switch]');
                    if (sw) {
                        setParam(ctx, sw.dataset.pdSwitch, sw.checked ? 'true' : 'false',
                            { keepOpen: true });
                    }
                });

                paint();

                this._paint = paint;
                this._moveParam = moveHighlight;
                this._moveOption = moveOption;
            },

            /** 就地重绘（不拆 DOM）。 */
            refresh() {
                if (typeof this._paint === 'function') this._paint();
            },

            onKey(event) {
                const params = visibleParams(ctx);
                if (!params.length) return false;
                const current = params[nav.param];
                const optionCount = current ? (current.options || []).length : 0;

                if (event.key === 'Escape') { dd.close(); return true; }
                if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    moveHighlightDown(1);
                    return true;
                }
                if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    moveHighlightDown(-1);
                    return true;
                }
                if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    moveOptionBy(1);
                    return true;
                }
                if (event.key === 'ArrowLeft') {
                    event.preventDefault();
                    moveOptionBy(-1);
                    return true;
                }
                if (event.key === 'Enter' || event.key === ' ' || event.key === 'Tab') {
                    const param = params[nav.param];
                    const option = param && (param.options || [])[nav.option];
                    if (option) setParam(ctx, param.id, option.value);
                    return true;
                }
                return false;

                function moveHighlightDown(delta) {
                    nav.param = (nav.param + delta + params.length) % params.length;
                    const param = params[nav.param];
                    const options = param.options || [];
                    const found = options.findIndex((o) => o.value === ctxParams(ctx)[param.id]);
                    nav.option = found >= 0 ? found : 0;
                    if (panel._paint) panel._paint();
                }
                function moveOptionBy(delta) {
                    if (!optionCount) return;
                    nav.option = (nav.option + delta + optionCount) % optionCount;
                    if (panel._paint) panel._paint();
                }
            },
        };

        dd.show(trigger, shell, [], panel);
    }

    /**
     * 改一个参数。
     *
     * OpenTu 选完枚举就关菜单，但**输入框打字 / 掷骰子**时菜单留着
     * （ParametersDropdown.tsx:302-315）。
     */
    function setParam(ctx, paramId, value, options) {
        if (typeof ctx.setParam === 'function') ctx.setParam(paramId, value, options);
        if (!options || !options.keepOpen) {
            dd.close();
            if (typeof ctx.onRerender === 'function') ctx.onRerender();
            return;
        }
        // Keep the menu open: a full re-render would tear the dropdown out of
        // the DOM mid-interaction. The panel repaints itself in place.
        if (dd.panel && typeof dd.panel.refresh === 'function') dd.panel.refresh();
        if (typeof ctx.onRerender === 'function') ctx.onRerender();
    }

    /* ── 数量菜单（OpenTu CountDropdown.tsx） ─────────────────────────── */

    const COUNT_OPTIONS = [1, 2, 3, 4, 5, 10, 20];

    function openCountMenu(trigger, ctx) {
        const current = ctxCount(ctx);
        const options = COUNT_OPTIONS.map((count) => ({
            selected: count === current,
            onSelect: () => {
                if (typeof ctx.setCount === 'function') ctx.setCount(count);
                if (typeof ctx.onRerender === 'function') ctx.onRerender();
            },
        }));
        const html =
            '<div class="aib-dd__header">' + svg('sparkles', 14) + '<span>生成数量 (↑↓ Tab)</span></div>' +
            '<div class="aib-dd__list">' +
            COUNT_OPTIONS.map((count) =>
                '<div class="aib-dd__item' + (count === current ? ' aib-dd__item--selected' : '') + '">' +
                '<span class="aib-dd__item-label">' + count + ' 个</span>' +
                (count === current ? '<span class="aib-dd__item-check">' + svg('check', 14) + '</span>' : '') +
                '</div>'
            ).join('') +
            '</div>';
        dd.show(trigger, html, options);
    }

    /* ── 触发器绑定 ──────────────────────────────────────────────────── */

    /**
     * 点外面就收起菜单。
     *
     * 挂在共享模块上（而不是各自的调用方）—— 下拉框只有一份，
     * 同一时刻只可能有一个开着。
     */
    document.addEventListener('mousedown', (event) => {
        if (!dd.open) return;
        const target = event.target;
        if (dd.node && dd.node.contains(target)) return;
        if (dd.trigger && dd.trigger.contains(target)) return;
        dd.close();
    }, true);

    /**
     * 把一个触发按钮接到一个菜单上。
     *
     * ``mousedown`` 里 ``preventDefault`` 是必须的 —— 否则焦点会从输入框
     * 跑掉，用户正在打的字就没了。
     */
    function bindTrigger(node, builder) {
        if (!node) return;
        node.addEventListener('mousedown', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (node.disabled) return;
            if (dd.open && dd.trigger === node) { dd.close(); return; }
            builder(node);
        });
        node.addEventListener('keydown', (event) => {
            if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
                event.preventDefault();
                if (node.disabled) return;
                if (dd.open && dd.trigger === node) { dd.close(); return; }
                builder(node);
            }
        });
    }

    window.MagpieGenerationPicker = {
        dd: dd,
        syncTheme: () => dd.syncTheme(),
        svg: svg,
        esc: esc,
        COUNT_OPTIONS: COUNT_OPTIONS,
        compatibleParams: compatibleParams,
        paramModelId: paramModelId,
        paramDefaults: paramDefaults,
        visibleParams: visibleParams,
        paramSummaryLabel: paramSummaryLabel,
        modelTriggerHtml: modelTriggerHtml,
        paramTriggerHtml: paramTriggerHtml,
        countTriggerHtml: countTriggerHtml,
        openModelMenu: openModelMenu,
        openParamMenu: openParamMenu,
        openCountMenu: openCountMenu,
        bindTrigger: bindTrigger,
        pickModel: pickModel,
        // 供调用方读取当前型号的兼容参数（画布按型号算卡片参数）。
        modelNameOf: modelNameOf,
        shortCodeOf: shortCodeOf,
    };

    /* 交给真正的全局 window —— 上面那个形参只是为了让函数体里写起来顺手。 */
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
