/* ═══════════════════════════════════════════════════════════════════
   Magpie — TuZi Account Panel & Token Picker
   1:1 port of OpenTu 1.1.29:
     • TuziAccountPanel.tsx   → account metrics, group multi-select, token list
     • TuziTokenPicker.tsx    → "添加已有令牌" / "创建新令牌" tabs
     • tuzi-token-auth.ts     → system token storage
     • tuzi-managed-providers.ts → group → provider profile mapping

   The panel is rendered inside the settings dialog's main area when the
   user opens the TuZi account section of the provider catalogue.

   Vanilla JS, no framework, no build step.
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    const state = {
        account: null,
        groups: [],
        tokens: [],
        selectedGroups: new Set(),
        mode: 'import',
        tokenName: 'OpenTu 日常使用',
        apiKey: '',
        selectedTokenId: '',
        loading: false,
        error: '',
        host: null,
    };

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

    // ── Data loading ──────────────────────────────────────────────────

    function load() {
        state.loading = true;
        state.error = '';
        render();
        return apiFetch('/api/tuzi/account')
            .then((res) => {
                state.loading = false;
                state.account = res;
                state.groups = res.groups || [];
                state.tokens = res.tokens || [];
                if (!state.selectedGroups.size) {
                    state.groups.forEach((group) => state.selectedGroups.add(group.group));
                }
                if (!res.ok && res.error) state.error = res.error;
                render();
            })
            .catch((err) => {
                state.loading = false;
                state.error = err.message;
                render();
            });
    }

    // ── Rendering ─────────────────────────────────────────────────────

    function render() {
        const host = state.host || el('sdTuziPanelHost');
        if (!host) return;

        const account = state.account || {};
        const metrics = account.metrics || {};
        const user = account.user || {};

        host.innerHTML =
            '<div class="sd-tuzi-panel">' +
            renderAccountHeader(user) +
            renderMetrics(metrics) +
            renderGroups() +
            renderTokens() +
            renderPicker() +
            '</div>';

        bind(host);
    }

    function renderAccountHeader(user) {
        const name = user.username || user.display_name || user.name || '未登录';
        const id = user.id != null ? ('ID ' + user.id) : '';
        return '<div class="sd-section">' +
            '<div class="sd-section-header"><div>' +
            '<h3 class="sd-section-title">TuZi 账户</h3>' +
            '<div class="sd-section-sub">' + esc(name) + (id ? ' · ' + esc(id) : '') + '</div>' +
            '</div>' +
            '<div class="sd-actions sd-actions--start">' +
            '<button class="sd-ghost-button" id="sdTuziRefresh">刷新</button>' +
            '</div></div>' +
            (state.error ? '<div class="sd-note sd-note--warn">' + esc(state.error) + '</div>' : '') +
            '</div>';
    }

    function renderMetrics(metrics) {
        const quota = metrics.quota;
        const used = metrics.usedQuota;
        const requests = metrics.requestCount;
        const quotaText = quota == null ? '—'
            : (Number(quota) / 500000).toFixed(2) + ' USD';
        const usedText = used == null ? '—'
            : (Number(used) / 500000).toFixed(2) + ' USD';
        return '<div class="sd-tuzi-metrics">' +
            '<div class="sd-tuzi-metric"><div class="sd-tuzi-metric-label">剩余额度</div>' +
            '<div class="sd-tuzi-metric-value">' + esc(quotaText) + '</div></div>' +
            '<div class="sd-tuzi-metric"><div class="sd-tuzi-metric-label">已用额度</div>' +
            '<div class="sd-tuzi-metric-value">' + esc(usedText) + '</div></div>' +
            '<div class="sd-tuzi-metric"><div class="sd-tuzi-metric-label">请求数</div>' +
            '<div class="sd-tuzi-metric-value">' + esc(requests == null ? '—' : requests) + '</div></div>' +
            '</div>';
    }

    function renderGroups() {
        if (!state.groups.length) {
            return '<div class="sd-section"><div class="sd-section-title">账户分组</div>' +
                '<div class="sd-model-empty">未获取到分组 — 请先在服务端配置 TuZi 系统令牌。</div></div>';
        }
        const chips = state.groups.map((group) => {
            const active = state.selectedGroups.has(group.group);
            return '<label class="sd-tuzi-group' + (active ? ' sd-tuzi-group--active' : '') + '">' +
                '<input type="checkbox" data-tuzi-group="' + esc(group.group) + '"' + (active ? ' checked' : '') +
                ' style="accent-color:var(--sd-accent)">' +
                esc(group.displayName || group.group) +
                '</label>';
        }).join('');
        return '<div class="sd-section">' +
            '<div class="sd-section-header"><div>' +
            '<h3 class="sd-section-title">账户分组</h3>' +
            '<div class="sd-section-sub">勾选需要同步到供应商列表的分组。</div>' +
            '</div>' +
            '<div class="sd-actions sd-actions--start">' +
            '<button class="sd-ghost-button" id="sdTuziSyncGroups">同步分组</button>' +
            '</div></div>' +
            '<div class="sd-tuzi-groups">' + chips + '</div>' +
            '</div>';
    }

    function tokenBadges(token) {
        const badges = [];
        if (token.expired) badges.push('<span class="sd-sidebar-badge sd-sidebar-badge--danger">已过期</span>');
        if (token.disabled) badges.push('<span class="sd-sidebar-badge sd-sidebar-badge--muted">已停用</span>');
        if (token.quotaExhausted) badges.push('<span class="sd-sidebar-badge sd-sidebar-badge--warning">额度已耗尽</span>');
        if (token.groupUnavailable) badges.push('<span class="sd-sidebar-badge sd-sidebar-badge--warning">分组不可用</span>');
        if (token.modelUnavailable) badges.push('<span class="sd-sidebar-badge sd-sidebar-badge--warning">模型不可用</span>');
        if (!badges.length) badges.push('<span class="sd-sidebar-badge sd-sidebar-badge--ok">可用</span>');
        return badges.join(' ');
    }

    function renderTokens() {
        if (!state.tokens.length) {
            return '<div class="sd-section"><div class="sd-section-title">令牌</div>' +
                '<div class="sd-model-empty">未获取到令牌。</div></div>';
        }
        const rows = state.tokens.map((token) =>
            '<div class="sd-token-row' + (state.selectedTokenId === token.id ? ' sd-token-row--selected' : '') +
            '" data-tuzi-token="' + esc(token.id) + '">' +
            '<span class="sd-token-copy">' +
            '<span class="sd-token-name">' + esc(token.name) + '</span>' +
            '<span class="sd-token-meta">' + esc(token.group || '—') + ' · ' +
            (token.unlimitedQuota ? '无限额度' : ('剩余 ' + (token.remainQuota == null ? '—' : token.remainQuota))) +
            '</span></span>' +
            tokenBadges(token) +
            '</div>'
        ).join('');
        return '<div class="sd-section">' +
            '<div class="sd-section-title">令牌</div>' +
            '<div class="sd-list-rows">' + rows + '</div>' +
            '</div>';
    }

    function renderPicker() {
        const importTab = state.mode === 'import';
        return '<div class="sd-section">' +
            '<div class="sd-section-header"><div>' +
            '<h3 class="sd-section-title">令牌选择器</h3>' +
            '<div class="sd-section-sub">导入一个已有令牌，或为选中的分组创建一个新令牌。</div>' +
            '</div></div>' +
            '<div class="sd-toggle-row" style="gap:8px">' +
            '<button class="sd-ghost-button' + (importTab ? '' : ' sd-button--fetch') +
            '" id="sdTuziModeImport">添加已有令牌</button>' +
            '<button class="sd-ghost-button' + (importTab ? '' : ' sd-button--fetch') +
            '" id="sdTuziModeCreate">创建新令牌</button>' +
            '</div>' +
            (importTab
                ? '<div class="sd-preference">' +
                  '<label class="sd-field"><span class="sd-label">API Key</span>' +
                  '<div class="sd-secret-input-wrap">' +
                  '<input class="sd-input" id="sdTuziApiKey" type="password" placeholder="sk-…" autocomplete="off">' +
                  '<button type="button" class="sd-secret-toggle" data-tuzi-secret-toggle="sdTuziApiKey">显示</button>' +
                  '</div></label>' +
                  '<div class="sd-field-hint">已保存的令牌会按指纹去重，重复导入不会创建新的供应商档案。</div>' +
                  '<div class="sd-actions"><button class="sd-button sd-button--fetch" id="sdTuziImportToken">导入令牌</button></div>' +
                  '</div>'
                : '<div class="sd-preference">' +
                  '<label class="sd-field"><span class="sd-label">令牌名称</span>' +
                  '<input class="sd-input" id="sdTuziTokenName" type="text" value="' + esc(state.tokenName) + '"></label>' +
                  '<div class="sd-field-hint">所选分组：' +
                  (Array.from(state.selectedGroups).join('、') || '未选择') + '</div>' +
                  '<div class="sd-actions"><button class="sd-button sd-button--fetch" id="sdTuziCreateToken">创建令牌</button></div>' +
                  '</div>') +
            '</div>';
    }

    // ── Bindings ──────────────────────────────────────────────────────

    function bind(host) {
        host.querySelectorAll('[data-tuzi-secret-toggle]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const input = el(btn.dataset.tuziSecretToggle);
                if (!input) return;
                const reveal = input.type === 'password';
                input.type = reveal ? 'text' : 'password';
                btn.textContent = reveal ? '隐藏' : '显示';
            });
        });

        host.querySelectorAll('[data-tuzi-group]').forEach((input) => {
            input.addEventListener('change', () => {
                const group = input.dataset.tuziGroup;
                if (input.checked) state.selectedGroups.add(group);
                else state.selectedGroups.delete(group);
                render();
            });
        });

        host.querySelectorAll('[data-tuzi-token]').forEach((row) => {
            row.addEventListener('click', () => {
                state.selectedTokenId = row.dataset.tuziToken;
                const token = state.tokens.find((t) => t.id === state.selectedTokenId);
                if (token && token.key) state.apiKey = token.key;
                render();
            });
        });

        const refreshBtn = el('sdTuziRefresh');
        if (refreshBtn) refreshBtn.addEventListener('click', load);

        const syncBtn = el('sdTuziSyncGroups');
        if (syncBtn) {
            syncBtn.addEventListener('click', () => {
                const groups = Array.from(state.selectedGroups);
                if (!groups.length) {
                    toast('请至少选择一个分组', 'warn');
                    return;
                }
                syncBtn.disabled = true;
                Promise.all(groups.map((group) => apiFetch('/api/tuzi/account/groups', {
                    method: 'POST',
                    body: JSON.stringify({ group: group }),
                })))
                    .then(() => {
                        toast('已同步 ' + groups.length + ' 个分组', 'ok');
                        if (window.MagpieApiConfig && typeof window.MagpieApiConfig.refresh === 'function') {
                            return window.MagpieApiConfig.refresh();
                        }
                        return null;
                    })
                    .catch((err) => toast('同步失败：' + err.message, 'error'))
                    .finally(() => { syncBtn.disabled = false; });
            });
        }

        const importModeBtn = el('sdTuziModeImport');
        if (importModeBtn) {
            importModeBtn.addEventListener('click', () => {
                state.mode = 'import';
                render();
            });
        }
        const createModeBtn = el('sdTuziModeCreate');
        if (createModeBtn) {
            createModeBtn.addEventListener('click', () => {
                state.mode = 'create';
                render();
            });
        }

        const importBtn = el('sdTuziImportToken');
        if (importBtn) {
            importBtn.addEventListener('click', () => {
                const input = el('sdTuziApiKey');
                const apiKey = ((input && input.value) || state.apiKey || '').trim();
                if (!apiKey) {
                    toast('请输入 API Key', 'warn');
                    return;
                }
                const groups = Array.from(state.selectedGroups);
                importBtn.disabled = true;
                apiFetch('/api/tuzi/account/tokens', {
                    method: 'POST',
                    body: JSON.stringify({
                        mode: 'import',
                        apiKey: apiKey,
                        group: groups[0] || '',
                        displayName: groups[0] ? (groups[0] + ' 令牌') : 'TuZi 令牌',
                    }),
                }).then(() => {
                    toast('令牌已导入', 'ok');
                    if (input) input.value = '';
                    if (window.MagpieApiConfig && typeof window.MagpieApiConfig.refresh === 'function') {
                        return window.MagpieApiConfig.refresh();
                    }
                    return null;
                }).catch((err) => toast('导入失败：' + err.message, 'error'))
                    .finally(() => { importBtn.disabled = false; });
            });
        }

        const createBtn = el('sdTuziCreateToken');
        if (createBtn) {
            createBtn.addEventListener('click', () => {
                const nameInput = el('sdTuziTokenName');
                const name = ((nameInput && nameInput.value) || state.tokenName || '').trim();
                const groups = Array.from(state.selectedGroups);
                if (!groups.length) {
                    toast('请至少选择一个分组', 'warn');
                    return;
                }
                createBtn.disabled = true;
                apiFetch('/api/tuzi/account/tokens', {
                    method: 'POST',
                    body: JSON.stringify({ mode: 'create', name: name, groups: groups }),
                }).then((res) => {
                    if (!res.ok) {
                        // The deployment does not implement token creation —
                        // fall back to adding a TuZi group instead.
                        if (res.fallback === 'group') {
                            toast('该站点不支持创建令牌，已切换为「添加 Tuzi 分组」', 'warn');
                            return apiFetch('/api/tuzi/account/groups', {
                                method: 'POST',
                                body: JSON.stringify({ group: groups[0] }),
                            }).then(() => {
                                toast('已添加 TuZi 分组', 'ok');
                                if (window.MagpieApiConfig && typeof window.MagpieApiConfig.refresh === 'function') {
                                    return window.MagpieApiConfig.refresh();
                                }
                                return null;
                            });
                        }
                        throw new Error(res.error || '创建令牌失败');
                    }
                    toast('令牌已创建', 'ok');
                    return load();
                }).catch((err) => toast('创建失败：' + err.message, 'error'))
                    .finally(() => { createBtn.disabled = false; });
            });
        }
    }

    // ── Public API ────────────────────────────────────────────────────

    function open(host) {
        state.host = host || el('sdTuziPanelHost');
        load();
    }

    window.MagpieApiConfigTuzi = {
        state: state,
        open: open,
        load: load,
        render: render,
    };
})();
