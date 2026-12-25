/* ═══════════════════════════════════════════════════════════════════
   Magpie — 首次启动的最小 API 配置向导（阶段三.2）

   向导问四件事：API 地址、API Key、模型、连通性。

   **服务端决定要不要弹**：``GET /api/setup/status`` 返回
   ``needsSetup``。前端不自己猜 —— 「这个库配过 API 没有」是服务端
   的事实，前端猜就会出现「界面说配好了、实际上没有」这种最难查的
   偏差。

   **不新造轮子**：地址的规范化、连通性探测、模型发现都在服务端
   （``magpie/setup_wizard.py`` → ``magpie/api_config.py``），前端只
   负责渲染和收集输入。

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function (window) {
    'use strict';

    const state = {
        // The wizard is open.
        open: false,
        // The library has no usable channel → the wizard must show.
        needsSetup: false,
        // The last status the server reported.
        status: null,
        // The input values.
        baseUrl: '',
        apiKey: '',
        apiFormat: 'openai',
        // The models the upstream returned.
        models: [],
        // The user's picks — bare model names.
        imageModel: '',
        textModel: '',
        // The models the user checked in the list.
        selectedModels: [],
        // The probe / discover / apply states.
        probing: false,
        discovering: false,
        applying: false,
        probeOk: false,
        error: '',
        notice: '',
    };

    function el(id) { return document.getElementById(id); }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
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

    // ── The model's capability → a Chinese label ──────────────────────

    const CAPABILITY_LABELS = {
        image: '图片',
        video: '视频',
        audio: '音频',
        text: '文本',
    };

    function capabilityLabel(model) {
        const capability = model.capability || model.type || '';
        return CAPABILITY_LABELS[capability] || '';
    }

    function modelId(model) {
        return model.id || model.name || '';
    }

    /**
     * The first image model and the first text model of a list.
     *
     * The wizard pre-selects them so the user can press 完成 without
     * picking anything — but the *picks* are still explicit, the user
     * only has to override them if the defaults are wrong.
     */
    function defaultPicks(models) {
        let imageModel = '';
        let textModel = '';
        (models || []).forEach((model) => {
            const capability = model.capability || model.type || '';
            const id = modelId(model);
            if (!id) return;
            if (capability === 'image' && !imageModel) imageModel = id;
            if (capability === 'text' && !textModel) textModel = id;
        });
        return { imageModel: imageModel, textModel: textModel };
    }

    // ── Rendering ──────────────────────────────────────────────────────

    function render() {
        const backdrop = el('sdSetupBackdrop');
        if (backdrop) backdrop.hidden = !state.open;
        if (!state.open) return;

        const baseUrlInput = el('sdSetupBaseUrl');
        if (baseUrlInput && document.activeElement !== baseUrlInput) {
            baseUrlInput.value = state.baseUrl;
        }
        const keyInput = el('sdSetupApiKey');
        if (keyInput && document.activeElement !== keyInput) {
            keyInput.value = state.apiKey;
        }

        const formatSelect = el('sdSetupApiFormat');
        if (formatSelect) formatSelect.value = state.apiFormat;

        const imageSelect = el('sdSetupImageModel');
        if (imageSelect) {
            const options = state.models
                .filter((model) => (model.capability || model.type) === 'image')
                .map((model) => modelId(model));
            renderSelect(imageSelect, options, state.imageModel,
                '（先探测上游，再挑一个图片模型）');
        }

        const textSelect = el('sdSetupTextModel');
        if (textSelect) {
            const options = state.models
                .filter((model) => (model.capability || model.type) === 'text')
                .map((model) => modelId(model));
            renderSelect(textSelect, options, state.textModel,
                '（可选，留空则用默认文本模型）');
        }

        const modelList = el('sdSetupModels');
        if (modelList) {
            modelList.innerHTML = state.models.map((model) => {
                const id = modelId(model);
                const checked = state.selectedModels.indexOf(id) >= 0 ? ' checked' : '';
                return '<label class="sd-setup-model">' +
                    '<input type="checkbox" value="' + esc(id) + '"' + checked +
                    ' onchange="MagpieSetupWizard.toggleModel(this.value, this.checked)">' +
                    '<span>' + esc(id) + '</span>' +
                    '<span class="sd-setup-model-capability">' +
                    esc(capabilityLabel(model)) + '</span>' +
                    '</label>';
            }).join('');
            modelList.hidden = state.models.length === 0;
        }

        const probeBtn = el('sdSetupProbeBtn');
        if (probeBtn) {
            probeBtn.disabled = state.probing || !state.baseUrl.trim() || !state.apiKey.trim();
            probeBtn.innerHTML = state.probing
                ? '<span class="sd-setup-spinner"></span> 探测中…'
                : '探测连通性';
        }

        const discoverBtn = el('sdSetupDiscoverBtn');
        if (discoverBtn) {
            discoverBtn.disabled = state.discovering || !state.baseUrl.trim() || !state.apiKey.trim();
            discoverBtn.innerHTML = state.discovering
                ? '<span class="sd-setup-spinner"></span> 拉取中…'
                : '获取模型';
        }

        const applyBtn = el('sdSetupApplyBtn');
        if (applyBtn) {
            applyBtn.disabled = state.applying || !state.probeOk;
            applyBtn.innerHTML = state.applying
                ? '<span class="sd-setup-spinner"></span> 保存中…'
                : '完成';
        }

        const note = el('sdSetupNote');
        if (note) {
            let kind = 'info';
            let text = state.notice;
            if (state.error) {
                kind = 'error';
                text = state.error;
            } else if (state.probeOk && !text) {
                kind = 'ok';
                text = '连通性正常 —— 可以完成配置了。';
            }
            note.className = 'sd-setup-note sd-setup-note--' + kind;
            note.textContent = text;
            note.hidden = !text;
        }
    }

    function renderSelect(select, options, selected, placeholder) {
        const current = selected || select.value || '';
        const html = ['<option value="">' + esc(placeholder) + '</option>'];
        options.forEach((option) => {
            const picked = option === current ? ' selected' : '';
            html.push('<option value="' + esc(option) + '"' + picked + '>' +
                esc(option) + '</option>');
        });
        select.innerHTML = html.join('');
        select.value = current;
    }

    // ── Actions ────────────────────────────────────────────────────────

    function setBaseUrl(value) {
        state.baseUrl = String(value || '');
        state.probeOk = false;
        state.error = '';
        render();
    }

    function setApiKey(value) {
        state.apiKey = String(value || '');
        state.probeOk = false;
        state.error = '';
        render();
    }

    function setApiFormat(value) {
        state.apiFormat = String(value || 'openai');
        render();
    }

    function setImageModel(value) {
        state.imageModel = String(value || '');
        render();
    }

    function setTextModel(value) {
        state.textModel = String(value || '');
        render();
    }

    function toggleModel(id, checked) {
        const index = state.selectedModels.indexOf(id);
        if (checked && index < 0) state.selectedModels.push(id);
        if (!checked && index >= 0) state.selectedModels.splice(index, 1);
        render();
    }

    function probe() {
        if (!state.baseUrl.trim() || !state.apiKey.trim()) {
            state.error = '请先填写 API 地址和 API Key。';
            render();
            return Promise.resolve(null);
        }
        state.probing = true;
        state.probeOk = false;
        state.error = '';
        state.notice = '';
        render();
        return apiFetch('/api/setup/probe', {
            method: 'POST',
            body: JSON.stringify({
                baseUrl: state.baseUrl,
                apiKey: state.apiKey,
                apiFormat: state.apiFormat,
            }),
        }).then((res) => {
            state.probing = false;
            if (res.ok) {
                state.probeOk = true;
                state.notice = res.latency != null
                    ? '连通性正常（' + res.latency + ' ms）。'
                    : '连通性正常。';
            } else {
                state.error = res.error || '探测失败。';
            }
            render();
            return res;
        }).catch((err) => {
            state.probing = false;
            state.error = err.message || '探测失败。';
            render();
            return null;
        });
    }

    function discover() {
        if (!state.baseUrl.trim() || !state.apiKey.trim()) {
            state.error = '请先填写 API 地址和 API Key。';
            render();
            return Promise.resolve(null);
        }
        state.discovering = true;
        state.error = '';
        render();
        return apiFetch('/api/setup/discover', {
            method: 'POST',
            body: JSON.stringify({
                baseUrl: state.baseUrl,
                apiKey: state.apiKey,
                apiFormat: state.apiFormat,
            }),
        }).then((res) => {
            state.discovering = false;
            if (res.ok) {
                state.models = res.models || [];
                const picks = defaultPicks(state.models);
                if (!state.imageModel) state.imageModel = picks.imageModel;
                if (!state.textModel) state.textModel = picks.textModel;
                if (!state.selectedModels.length) {
                    state.selectedModels = state.models
                        .filter((model) => (model.capability || model.type) === 'image')
                        .map(modelId)
                        .slice(0, 3);
                }
                state.notice = '拉到了 ' + state.models.length + ' 个模型。';
            } else {
                state.error = res.error || '拉取模型失败。';
            }
            render();
            return res;
        }).catch((err) => {
            state.discovering = false;
            state.error = err.message || '拉取模型失败。';
            render();
            return null;
        });
    }

    function apply() {
        if (!state.probeOk) {
            state.error = '请先探测连通性 —— 不通的上游配了也生成不出图。';
            render();
            return Promise.resolve(null);
        }
        state.applying = true;
        state.error = '';
        render();
        const models = state.selectedModels.slice();
        if (state.imageModel && models.indexOf(state.imageModel) < 0) {
            models.push(state.imageModel);
        }
        if (state.textModel && models.indexOf(state.textModel) < 0) {
            models.push(state.textModel);
        }
        return apiFetch('/api/setup/apply', {
            method: 'POST',
            body: JSON.stringify({
                baseUrl: state.baseUrl,
                apiKey: state.apiKey,
                apiFormat: state.apiFormat,
                imageModel: state.imageModel,
                textModel: state.textModel,
                models: models,
            }),
        }).then((res) => {
            state.applying = false;
            state.open = false;
            state.needsSetup = false;
            state.status = res.status || state.status;
            render();
            // The clients that render the model list have to learn about the
            // new channel — otherwise the composer still shows the old
            // (empty) list.
            if (window.MagpieApiConfig && typeof window.MagpieApiConfig.refresh === 'function') {
                window.MagpieApiConfig.refresh();
            }
            document.dispatchEvent(new CustomEvent('magpie:setup-completed'));
            return res;
        }).catch((err) => {
            state.applying = false;
            state.error = err.message || '保存失败。';
            render();
            return null;
        });
    }

    function dismiss() {
        state.open = false;
        render();
        return apiFetch('/api/setup/dismiss', { method: 'POST' })
            .then((res) => {
                state.status = res;
                return res;
            })
            .catch(() => null);
    }

    function show() {
        state.open = true;
        state.error = '';
        state.notice = '';
        render();
    }

    function hide() {
        state.open = false;
        render();
    }

    // ── The server's verdict ───────────────────────────────────────────

    /**
     * Ask the server whether the wizard is needed.
     *
     * The answer is the server's alone — a client-side guess would end up
     * saying 「配好了」 for a library that has no channel at all.
     */
    function checkStatus() {
        return apiFetch('/api/setup/status')
            .then((res) => {
                state.status = res;
                state.needsSetup = !!(res && res.needsSetup);
                if (state.needsSetup) show();
                else hide();
                return res;
            })
            .catch(() => {
                // The status endpoint is unreachable — do not block the app.
                state.needsSetup = false;
                hide();
                return null;
            });
    }

    // ── Bootstrapping ─────────────────────────────────────────────────

    function init() {
        const baseUrlInput = el('sdSetupBaseUrl');
        if (baseUrlInput) {
            baseUrlInput.addEventListener('input', (event) => {
                setBaseUrl(event.target.value);
            });
        }
        const keyInput = el('sdSetupApiKey');
        if (keyInput) {
            keyInput.addEventListener('input', (event) => {
                setApiKey(event.target.value);
            });
        }
        const formatSelect = el('sdSetupApiFormat');
        if (formatSelect) {
            formatSelect.addEventListener('change', (event) => {
                setApiFormat(event.target.value);
            });
        }
        const imageSelect = el('sdSetupImageModel');
        if (imageSelect) {
            imageSelect.addEventListener('change', (event) => {
                setImageModel(event.target.value);
            });
        }
        const textSelect = el('sdSetupTextModel');
        if (textSelect) {
            textSelect.addEventListener('change', (event) => {
                setTextModel(event.target.value);
            });
        }
        const probeBtn = el('sdSetupProbeBtn');
        if (probeBtn) probeBtn.addEventListener('click', probe);
        const discoverBtn = el('sdSetupDiscoverBtn');
        if (discoverBtn) discoverBtn.addEventListener('click', discover);
        const applyBtn = el('sdSetupApplyBtn');
        if (applyBtn) applyBtn.addEventListener('click', apply);
        const dismissBtn = el('sdSetupDismissBtn');
        if (dismissBtn) dismissBtn.addEventListener('click', dismiss);
        const closeBtn = el('sdSetupCloseBtn');
        if (closeBtn) closeBtn.addEventListener('click', dismiss);

        render();
        checkStatus();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.MagpieSetupWizard = {
        state: state,
        show: show,
        hide: hide,
        checkStatus: checkStatus,
        probe: probe,
        discover: discover,
        apply: apply,
        dismiss: dismiss,
        toggleModel: toggleModel,
        setBaseUrl: setBaseUrl,
        setApiKey: setApiKey,
        setApiFormat: setApiFormat,
        setImageModel: setImageModel,
        setTextModel: setTextModel,
        defaultPicks: defaultPicks,
        capabilityLabel: capabilityLabel,
    };
})(window);
