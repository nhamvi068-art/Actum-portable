/* Magpie 图库助手 —— 面板外壳。
 *
 * 消息列表、输入框、附件、历史抽屉已经迁到 Vue3 组件里
 * （chat-components.js / chat-message.js / chat-composer.js /
 * gallery-chat-vue.js）。这个文件只留三件事：
 *
 * 1. 浮卡外壳的开合（跟图库的第三栏布局联动）
 * 2. 与图库画布的联动（引用图片、在画布里定位成果文件）
 * 3. 检索范围的上下文（当前项目 / 全局主图库）
 *
 * 引 Vue3 是为了这个面板后续要长成「完整功能」的形态 —— 99AI 的对话
 * UI 有 3000+ 行 Vue（活动时间线、成果文件媒体区、流式归约 store），
 * 原生 JS 写这个会失控。Vue 用本地静态化的 vue.global.prod.js，
 * 不引入构建链，``python -m magpie.gallery`` 仍然直接跑。
 */
(function () {
    'use strict';

    const STORAGE_OPEN_KEY = 'magpie.chat.open';

    const state = {
        open: false,
        // 'current' = 当前项目/文件夹, 'all' = 全局主图库
        scope: 'current',
    };

    // ── DOM 辅助 ──────────────────────────────────────────────────────

    function $(selector, root) {
        return (root || document).querySelector(selector);
    }

    function api(path, options) {
        return fetch(path, options).then(async (response) => {
            let payload = null;
            try {
                payload = await response.json();
            } catch (err) {
                payload = null;
            }
            if (!response.ok) {
                const detail = (payload && (payload.error || payload.detail)) || `请求失败（${response.status}）`;
                throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
            }
            return payload;
        });
    }

    // ── 面板骨架 ──────────────────────────────────────────────────────

    const PANEL_HTML = `
<div class="chat-panel-inner">
    <div id="chat-app"></div>
</div>`;

    let panel = null;
    let vueMounted = false;

    function ensurePanel() {
        if (panel && document.body.contains(panel)) return panel;
        // The template ships an empty <div class="chat-panel" id="chatPanel">.
        // Reuse it when it is there so the markup lives in one place.
        const existing = document.getElementById('chatPanel');
        if (existing && existing.classList.contains('chat-panel')) {
            existing.innerHTML = PANEL_HTML;
            panel = existing;
        } else {
            const host = document.createElement('div');
            host.innerHTML = PANEL_HTML;
            panel = document.createElement('div');
            panel.className = 'chat-panel';
            panel.id = 'chatPanel';
            panel.innerHTML = host.innerHTML;
            document.body.appendChild(panel);
        }
        bindPanelEvents();
        mountVue();
        return panel;
    }

    /**
     * 把 Vue 应用挂到面板里。
     *
     * Vue3 走本地静态化的全局构建（vue.global.prod.js），组件用运行时
     * 模板字符串写 —— 不需要打包步骤，浏览器直接跑。
     */
    function mountVue() {
        if (vueMounted) return;
        if (typeof window.MagpieChatMount !== 'function') {
            console.warn('[magpie] Vue chat app 未加载，对话面板不可用');
            return;
        }
        try {
            window.MagpieChatMount();
            vueMounted = true;
        } catch (err) {
            console.error('[magpie] Vue chat app 挂载失败', err);
        }
    }

    function bindPanelEvents() {
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && state.open) closeChatPanel();
        });
    }

    // ── 开关 ──────────────────────────────────────────────────────────

    /* The toolbar orb.
     *
     * It is a live canvas scene (aurora-orb.js) rather than a static
     * icon, so the toolbar says "the engine is awake" the same way the
     * welcome screen does. At 28px the reference implementation's
     * details are tuned differently than the big one:
     *
     *   - the sphere fills 45.5% of the canvas, so the icon is plump
     *     instead of a small ball floating in whitespace;
     *   - no light ribbons — two blurred waves at 28px just smear;
     *   - four big bokeh spots instead of fourteen tiny ones;
     *   - the outline barely wobbles, so the edge stays crisp.
     */
    let triggerOrb = null;

    function miniBokeh() {
        return Array.from({ length: 4 }, (_, i) => ({
            angle: (i / 4) * Math.PI * 2 + 0.4,
            dist: 0.24 + (i % 2) * 0.28,
            size: 1.4 + (i === 0 ? 1.0 : 0.4),
            speed: 0.35 + i * 0.17,
            phase: i * 1.5,
            isHero: i < 2
        }));
    }

    function mountTriggerOrb() {
        const canvas = document.getElementById('chat-trigger-orb');
        const trigger = document.getElementById('chat-trigger');
        const factory = window.MagpieAuroraOrb;
        if (!canvas || !factory || !factory.mount) return;

        triggerOrb = factory.mount(canvas, {
            size: 28,
            palette: factory.MINI_PALETTE,
            bokeh: miniBokeh(),
            orbScale: 0.455,
            morph: 0.011,
            speed: 2.4,
            drift: 0,
            breathe: 0,
            swell: 0,
            coreAlpha: 0.48,
            ribbons: false,
            rimColor: 'rgba(124, 58, 237, 0.28)',
            rimBoost: 0.2,
            maxDpr: 3,
            /* 跟随鼠标：小图标位移幅度比大球更小，否则 28px 里会晃到出界。 */
            follow: true,
            followSpread: 4.5,
            focusRadius: 2.2,
            parallax: 0.55,
        });
        if (!triggerOrb) return;

        /* Hovering the button speeds the aurora up — the icon reacts
           before you click it. */
        if (trigger) {
            trigger.addEventListener('mouseenter', () => triggerOrb.setSpeed(1.9));
            trigger.addEventListener('mouseleave', () => triggerOrb.setSpeed(1));
        }
    }

    function openChatPanel() {
        ensurePanel();
        state.open = true;
        panel.classList.add('open');
        document.body.classList.add('chat-panel-open');
        rememberOpen(true);
        const trigger = document.getElementById('chat-trigger');
        if (trigger) trigger.classList.add('active');
        refreshScopeLabel();
        // 面板每次打开都同步一次文本模型徽章 —— 设置里改完预设回到
        // 画布，不用刷新页面也能看到新模型名。
        if (window.MagpieChatBridge
                && typeof window.MagpieChatBridge.reloadModel === 'function') {
            window.MagpieChatBridge.reloadModel();
        }
    }

    function closeChatPanel() {
        state.open = false;
        if (panel) {
            panel.classList.remove('open');
        }
        document.body.classList.remove('chat-panel-open');
        rememberOpen(false);
        const trigger = document.getElementById('chat-trigger');
        if (trigger) trigger.classList.remove('active');
    }

    function rememberOpen(open) {
        try {
            localStorage.setItem(STORAGE_OPEN_KEY, open ? '1' : '0');
        } catch (err) { /* 隐私模式下忽略 */ }
    }

    function toggleChatPanel() {
        if (state.open) closeChatPanel();
        else openChatPanel();
    }

    // ── 检索范围 ──────────────────────────────────────────────────────

    /**
     * 当前范围的名字和数量 —— 直接读图库正在展示的上下文，
     * 这样右栏说的「当前项目 22」和中间画布看到的是同一个东西。
     */
    function currentScopeInfo() {
        const context = window.MagpieGalleryContext;
        const folderId = context && typeof context.getFolderId === 'function'
            ? context.getFolderId() : null;
        const folderName = context && typeof context.getFolderName === 'function'
            ? context.getFolderName() : '';
        return {
            folderId: folderId,
            folderName: folderName || window._lastFolderName || '',
        };
    }

    function setScope(scope) {
        state.scope = scope === 'all' ? 'all' : 'current';
        refreshScopeLabel();
    }

    async function refreshScopeLabel() {
        const info = currentScopeInfo();
        const root = $('#chat-panel-scope', panel) || document;
        const currentLabel = root.querySelector('#chat-scope-current');
        if (currentLabel) {
            currentLabel.textContent = info.folderName
                ? `${info.folderName}`
                : '当前项目';
        }
        const allLabel = root.querySelector('#chat-scope-all');
        if (!allLabel) return;

        try {
            const stats = await api('/api/stats');
            const total = (stats && stats.total) || 0;
            allLabel.textContent = `全局主图库 (${total})`;
        } catch (err) {
            allLabel.textContent = '全局主图库';
        }    }

    // ── 与图库画布的联动 ──────────────────────────────────────────────

    /**
     * 把一张图挂到右侧的图库助手上，准备提问。
     *
     * 助手面板是第三栏而不是浮层，所以「引用」之后图片会停在右栏输入框
     * 上方，等用户补一句问题再发出去 —— 图片本身会随消息一起发到后端，
     * 模型能直接看到它。
     *
     * 引用是**累加**的：再引用一张不会把上一张挤掉，两张（乃至更多）
     * 会一起随下一条消息发给模型。
     */
    function referenceAsset(asset) {
        if (!asset || !asset.id) return;
        const referenced = {
            id: Number(asset.id),
            title: asset.title || asset.filename || `#${asset.id}`,
            url: asset.url || `/api/thumb/${asset.id}?w=300`,
        };
        // 交给 Vue 应用渲染引用卡片（它自己处理去重）。
        //
        // 引用存在服务端（按会话），所以这一步是异步的。失败时要
        // 告诉用户 —— 静默失败会让人以为引用成功了，结果发出去时
        // 图根本没带上。
        if (window.MagpieChatBridge && typeof window.MagpieChatBridge.setReference === 'function') {
            Promise.resolve(window.MagpieChatBridge.setReference(referenced))
                .catch(() => {
                    if (typeof showToast === 'function') {
                        showToast('引用失败：无法保存到对话');
                    }
                });
        }
        if (!state.open) openChatPanel();
        // 画布上那张图也要亮起来 —— 右栏和中间画布是同一个工作区。
        const card = document.querySelector(`.card[data-img-id="${referenced.id}"]`);
        if (card) {
            card.classList.add('chat-focus');
            setTimeout(() => card.classList.remove('chat-focus'), 1600);
        }
    }

    /** 让画布滚到并高亮某张图。 */
    function focusGalleryImage(id) {
        const card = document.querySelector(`.card[data-img-id="${id}"]`);
        if (card) {
            card.scrollIntoView({ behavior: 'smooth', block: 'center' });
            card.classList.add('chat-focus');
            setTimeout(() => card.classList.remove('chat-focus'), 1600);
            return;
        }
        // 画布里没有这张图 —— 直接开灯箱。
        if (typeof openLightbox === 'function') openLightbox(id);
    }

    // ── 对外接口 ──────────────────────────────────────────────────────

    window.toggleChatPanel = toggleChatPanel;
    window.openChatPanel = openChatPanel;
    window.closeChatPanel = closeChatPanel;
    window.focusGalleryImage = focusGalleryImage;
    window.MagpieChat = {
        open: openChatPanel,
        close: closeChatPanel,
        toggle: toggleChatPanel,
        reference: referenceAsset,
        state: state,
        getScopeInfo: currentScopeInfo,
        setScope: setScope,
    };

    // 页面加载时把按钮接上。
    document.addEventListener('DOMContentLoaded', () => {
        ensurePanel();
        const trigger = document.getElementById('chat-trigger');
        if (trigger) trigger.addEventListener('click', toggleChatPanel);
        mountTriggerOrb();
        setScope('current');
        // 第三栏默认展开 —— 它是常驻工作区的一部分，不是一个临时抽屉。
        // 用户手动收起过就尊重那个选择。
        let remembered = null;
        try {
            remembered = localStorage.getItem(STORAGE_OPEN_KEY);
        } catch (err) { /* ignore */ }
        if (remembered === '0') {
            closeChatPanel();
        } else {
            openChatPanel();
        }
    });
})();
