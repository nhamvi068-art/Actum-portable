/* 对话面板的 Vue3 组件 —— 工具函数与成果文件组件。
 *
 * 引入 Vue3 是为了这个面板后续要长成「完整功能」的形态 —— 99AI 的对话
 * UI 有 3000+ 行 Vue（活动时间线、成果文件媒体区、流式归约 store），
 * 原生 JS 写这个会失控。
 *
 * 但不引入构建链：Vue 用 ``vue.global.prod.js``（本地静态化，不依赖
 * 外网），组件用运行时模板字符串写。将来要上 Vite 时，组件结构可以
 * 平滑迁移成 SFC。
 *
 * 参考位置：
 * - 成果文件媒体区：99AI ``Message/Text/MediaOutput.vue:200-253``
 * - 文件卡片：99AI ``Message/Text/OutputFileCard.vue``
 */
(function () {
    'use strict';

    if (!window.Vue) {
        console.warn('[magpie] Vue3 not loaded, chat panel falls back');
        return;
    }

    const { computed } = window.Vue;

    // ---- helpers ----

    function esc(text) {
        if (typeof window.escapeHtml === 'function') return window.escapeHtml(text);
        return String(text == null ? '' : text).replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[ch]));
    }

    // Minimal markdown: bold, inline code, fenced code, lists, headings.
    // No third-party library -- the panel only needs these few.
    function renderMarkdown(text) {
        if (!text) return '';

        // Fenced code blocks are pulled out FIRST and parked in `blocks`,
        // then put back at the very end. A code block cannot live inside a
        // <p>, so it has to travel as its own block all the way through.
        //
        // The placeholder uses a character that cannot occur in the source
        // text (a NUL), so a message that literally contains the marker
        // text can never be mistaken for a real placeholder.
        const blocks = [];
        let source = String(text).replace(/```([\s\S]*?)```/g, (m, code) => {
            blocks.push('<pre class="chat-code"><code>' + esc(code) + '</code></pre>');
            return '\n\u0000MAGPIE-CB-' + (blocks.length - 1) + '\u0000\n';
        });

        // Split the text into blocks on blank lines. Each block is rendered
        // on its own so that a block-level element (heading, list, code) is
        // never nested inside a <p>: the HTML parser closes the <p> on its
        // own and leaves the stray tags behind as broken markup.
        const chunks = source.split(/\n{2,}/);
        const html = chunks.map((chunk) => renderChunk(chunk, blocks)).join('');
        return html;
    }

    /**
     * Render one blank-line-separated chunk of markdown.
     *
     * A chunk is either a code placeholder, a heading, a list, or plain
     * prose. Everything that is not block-level stays inline and is wrapped
     * in a single <p> at the end.
     */
    function renderChunk(chunk, blocks) {
        const trimmed = chunk.trim();
        if (!trimmed) return '';

        // A code placeholder on its own — emit the <pre> verbatim.
        const onlyCode = trimmed.match(/^\u0000MAGPIE-CB-(\d+)\u0000$/);
        if (onlyCode) return blocks[Number(onlyCode[1])] || '';

        // A code placeholder mixed into prose — split it out so the <pre>
        // stays a sibling of the paragraphs instead of a child.
        if (trimmed.indexOf('\u0000MAGPIE-CB-') !== -1) {
            return trimmed.split(/(\u0000MAGPIE-CB-\d+\u0000)/).map((part) => {
                const codeOnly = part.match(/^\u0000MAGPIE-CB-(\d+)\u0000$/);
                if (codeOnly) return blocks[Number(codeOnly[1])] || '';
                return renderChunk(part, blocks);
            }).join('');
        }

        // Heading.
        const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
        if (heading) {
            const level = Math.min(heading[1].length, 4);
            const tag = level <= 2 ? 'h3' : 'h4';
            return '<' + tag + '>' + inline(heading[2]) + '</' + tag + '>';
        }

        // A list — every line starts with a bullet.
        const lines = trimmed.split('\n');
        if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
            const items = lines.map((line) => {
                const body = line.replace(/^\s*[-*]\s+/, '');
                return '<li>' + inline(body) + '</li>';
            }).join('');
            return '<ul>' + items + '</ul>';
        }

        // Plain prose — inline markup only, single line breaks become <br>.
        return '<p>' + inline(trimmed).replace(/\n/g, '<br>') + '</p>';
    }

    /** Render the inline markup of a single line: code, bold, italic. */
    function inline(text) {
        return esc(text)
            .replace(/`([^`\n]+)`/g, '<code>$1</code>')
            .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
            /* The opening `*` must not be glued to a word character, or
               `2*3*4` would turn into an italic run. The boundary covers
               ASCII punctuation, the CJK punctuation, AND the CJK
               ideographs themselves: Chinese text does not put a space
               around emphasis, so `和*斜体*` has to render as italic just
               like `and *italic*` does. Digits and Latin letters stay OUT
               of the class, which is what keeps `2*3*4` intact. */
            .replace(/(^|[\s(\[{<"'`\u3000-\u303F\uFF00-\uFF65\u4E00-\u9FFF])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    }

    function formatDuration(ms) {
        if (!ms && ms !== 0) return '';
        if (ms < 1000) return ms + 'ms';
        return (ms / 1000).toFixed(1) + 's';
    }

    function formatSize(bytes) {
        if (!bytes) return '';
        const kb = bytes / 1024;
        if (kb > 1024) return (kb / 1024).toFixed(1) + 'MB';
        return Math.round(kb) + 'KB';
    }

    // ---- output file card ----
    // Reference: 99AI ``Message/Text/OutputFileCard.vue``.
    const OutputFileCard = {
        props: {
            asset: { type: Object, required: true },
        },
        emits: ['preview'],
        template: `
            <div class="chat-file-card" @click="$emit('preview', asset)">
                <div class="chat-file-icon">&#128206;</div>
                <div class="chat-file-main">
                    <div class="chat-file-name">{{ asset.displayName || '未命名文件' }}</div>
                    <div class="chat-file-meta">{{ fileMeta }}</div>
                </div>
                <div class="chat-file-role" v-if="asset.role && asset.role !== 'final'">{{ roleLabel }}</div>
            </div>
        `,
        computed: {
            fileMeta() {
                const bits = [];
                if (this.asset.mimeType) bits.push(this.asset.mimeType);
                if (this.asset.size) bits.push(formatSize(this.asset.size));
                return bits.join(' / ');
            },
            roleLabel() {
                return this.asset.role === 'preview' ? '预览图' : '中间产物';
            },
        },
    };

    // ---- 批量生图的结果图 ----
    //
    // A+ 图是**一条长版式被切成若干段**（亚马逊的 A+ 模块本身就是
    // 这么做的）。用户在页面上看到的是从上到下连成一条的版式，
    // 所以这里竖着接起来，而不是排成一排缩略图 —— 排成排就等于
    // 把版式拆散了，用户再也看不出原图长什么样。
    //
    // 主图走方格：那是各自独立的白底图，没有版式关系。
    //
    // 两种状态：
    //   待确认（staged）—— 图还在暂存区，**没入库**。每张图带一个「✕」
    //     让用户把不要的挑出去，底部一个「确认入库」按钮。
    //   已入库（committed）—— 图已经是图库里的东西了，只剩一个「✕」
    //     把整张卡收掉（清卡片 ≠ 删图库里的图，那是两件事）。
    const BatchMedia = {
        props: {
            // 提取出来的图。每一项都带图库 id 和缩略图地址。
            images: { type: Array, default: () => [] },
            // 'main'（方格）还是 'aplus'（竖版式）。
            mode: { type: String, default: 'main' },
            // 图还在暂存区，等用户确认入库。
            staged: { type: Boolean, default: false },
            // 正在入库。
            committing: { type: Boolean, default: false },
        },
        emits: ['remove', 'commit'],
        template: `
            <div class="chat-batch-results" v-if="images.length">
                <div class="chat-batch-results-head">
                    <span v-if="staged">待确认 · {{ images.length }} 张</span>
                    <span v-else>已提取 {{ images.length }} 张</span>
                    <span v-if="isAplus">· A+ 长版式</span>
                </div>
                <div class="chat-batch-strip" v-if="isAplus">
                    <div class="chat-batch-strip-item"
                         v-for="(item, index) in images"
                         :key="item.token || (item.index != null ? item.index : item.id)"
                         :class="{ 'is-last': item.isLastInGroup }">
                        <img :src="item.url" :alt="item.label || ''" loading="lazy" />
                        <span class="chat-batch-strip-code">{{ item.code }}</span>
                        <!-- 暂存区的图：每张都能单独剔掉。 -->
                        <button v-if="staged" class="chat-batch-item-remove"
                                type="button" title="不要这张" aria-label="不要这张"
                                @click.stop="$emit('remove', index)">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                 stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
                                <path d="M6 6l12 12M18 6L6 18"/>
                            </svg>
                        </button>
                    </div>
                </div>
                <div class="chat-batch-grid" v-else>
                    <div class="chat-batch-grid-item"
                         v-for="(item, index) in images"
                         :key="item.token || (item.index != null ? item.index : item.id)">
                        <img :src="item.url" :alt="item.label || ''" loading="lazy" />
                        <span class="chat-batch-strip-code">{{ item.code }}</span>
                        <button v-if="staged" class="chat-batch-item-remove"
                                type="button" title="不要这张" aria-label="不要这张"
                                @click.stop="$emit('remove', index)">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                 stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
                                <path d="M6 6l12 12M18 6L6 18"/>
                            </svg>
                        </button>
                    </div>
                </div>

                <!-- 暂存区：确认之后才入库。
                     入库之后这些图才有图库 id，才能进批量画布的参考图池。 -->
                <div class="chat-batch-commit" v-if="staged">
                    <button class="chat-batch-commit-btn" type="button"
                            :disabled="committing || !images.length"
                            @click="$emit('commit')">
                        {{ committing ? '入库中…' : '确认入库（' + images.length + ' 张）' }}
                    </button>
                    <div class="chat-batch-commit-hint">
                        还没入库 —— 确认之后才会进图库和批量画布。
                    </div>
                </div>
            </div>
        `,
        computed: {
            isAplus() {
                // 方式说了算，但图自己也会说 —— 服务端给 A+ 图标了
                // ``isAplus``。两边都认：方式被改过、图还在的时候，
                // 排版应该跟着**图**走（那才是实际提取到的东西）。
                if (this.mode === 'aplus') return true;
                return (this.images || []).some((item) => item.isAplus);
            },
        },
    };

    // ---- 批量生图卡片 ----
    //
    // 这张卡是**搭在对话时间线上的一条气泡**，不是欢迎界面里的一块
    // 面板。区别很实际：欢迎界面只在对话为空时出现，卡片必须一直
    // 留在时间线上 —— 用户提取完还要接着聊。
    //
    // 卡片自己带一整套状态：链接 → 选方式 → 提取 → 看进度 → 看结果。
    // 这些状态**不在组件里**（组件是��函数式的）��而是父组件
    // （``gallery-chat-vue.js``）拿着，通过 props 传下来、事件收上去。
    //
    // 卡片里**没有**输入框 —— 说话统一走底部输入栏。批量画布模式下
    // 池子里的图会自动绑定到助手的引用上，用户在下面打字即可。
    const BatchCard = {
        components: { BatchMedia: BatchMedia },
        props: {
            // 卡片状态：``{id, url, mode, status, error, total, processed, images}``。
            card: { type: Object, required: true },
            // 正在提取（进度条在走）。
            busy: { type: Boolean, default: false },
            // 图还在暂存区，等用户确认入库。
            staged: { type: Boolean, default: false },
            // 正在入库。
            committing: { type: Boolean, default: false },
        },
        emits: ['extract', 'dismiss', 'remove', 'commit'],
        template: `
            <div class="chat-batch-card" :class="{ 'is-collapsed': collapsed }">
                <div class="chat-batch-head">
                    <span class="chat-batch-title">提取亚马逊图片</span>
                    <span class="chat-batch-badge" v-if="card.status === 'done'">已完成</span>
                    <!-- 「✕」：把这张卡从时间线上收掉。
                         卡片是搭在时间线上的一条气泡 —— 用户建了它、贴了
                         链接、提取了图，但那些活儿干完之后这张卡就没用了，
                         还占着地方。没有它的话，唯一能清掉卡片的办法是
                         删掉整个会话 —— 太重了。 -->
                    <button class="chat-batch-close" type="button"
                            title="移除这张卡片"
                            aria-label="移除这张卡片"
                            @click.stop="$emit('dismiss')">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                             stroke-width="2" stroke-linecap="round" aria-hidden="true">
                            <path d="M6 6l12 12M18 6L6 18"/>
                        </svg>
                    </button>
                </div>

                <!-- 入池之后**自动折叠**成这一行。
                     长图列表留着只是占地方 —— 用户想看再点开。 -->
                <button class="chat-batch-collapsed-bar"
                        type="button" v-if="collapsed"
                        @click="collapsedOverride = false">
                    <span class="chat-batch-collapsed-check">✓</span>
                    <span>已入池 {{ (card.images || []).length }} 张 · 展开查看</span>
                </button>

                <div v-show="!collapsed">
                <div class="chat-batch-hint">
                    粘贴亚马逊 listing 链接，选一种要提取的图。
                    提取出来的图会进批量画布当参考图。
                </div>

                <div class="chat-batch-row">
                    <input class="chat-batch-input" v-model="listingUrl"
                           type="text" placeholder="https://www.amazon.com/dp/B0XXXXXXXX"
                           @keydown.enter="startExtract" />
                </div>

                <!-- 提取方式：主图 / A+。
                     **没有「全部提取」** —— 全部抓回来会把用不上的
                     缩略图也塞进图池，裂变时每张都变成候选版式，
                     反而更乱。要哪种就点哪种。 -->
                <div class="chat-batch-modes">
                    <label class="chat-batch-mode"
                           :class="{ 'is-active': mode === 'main' }">
                        <input type="radio" value="main" v-model="mode" />
                        <span>主图提取</span>
                    </label>
                    <label class="chat-batch-mode"
                           :class="{ 'is-active': mode === 'aplus' }">
                        <input type="radio" value="aplus" v-model="mode" />
                        <span>A+ 提取</span>
                    </label>
                </div>

                <button class="chat-batch-btn" type="button"
                        :disabled="busy" @click="startExtract">
                    {{ busy ? '提取中…' : '提取' }}
                </button>

                <!-- 进度条 -->
                <div class="chat-batch-progress" v-if="busy">
                    <div class="chat-batch-progress-track">
                        <div class="chat-batch-progress-fill"
                             :style="{ width: percent + '%' }"></div>
                    </div>
                    <div class="chat-batch-progress-text">
                        {{ progressText }}
                    </div>
                </div>

                <div class="chat-batch-error" v-if="card.error">{{ card.error }}</div>

                <!-- 提取结果。
                     暂存状态下（图还没入库），每张图带「✕」，
                     底部还有「确认入库」。 -->
                <BatchMedia :images="card.images || []" :mode="mode"
                            :staged="staged" :committing="committing"
                            @remove="(index) => $emit('remove', index)"
                            @commit="$emit('commit')" />

                <!-- 卡片里**没有**自己的输入框。

                     以前这里有个「说说想怎么用这些图…」的回复框 —— 它跟
                     底部的输入栏是同一个动作（同一条发送通道），摆两
                     个地方只会让人分不清该在哪儿说话。而且它有个更实
                     在的毛病：提取出来的图**还没入库**的时候没有图库
                     id，回复框把话发出去，模型根本看不到图。

                     现在统一走底部输入栏：批量画布模式下池子里的图会
                     **自动绑定**到助手的引用上（见 syncBatchPoolToSession），
                     用户在下面打字就行。 -->
                </div>
            </div>
        `,
        data() {
            return {
                // 链接输入框的初值来自卡片 —— 刷新页面后卡片里已经
                // 填过链接，这里就把它显示出来，而不是让用户重贴一遍。
                listingUrl: (this.card && this.card.url) || '',
                // 提取方式也是卡片的一部分 —— 刷新后要跟当时选的那
                // 个一样（当时选的是 A+，单选框却显示着「主图」，
                // 用户会以为系统把它改了）。
                mode: (this.card && this.card.mode) || 'main',
                // 入池之后自动折叠成一行。
                //
                // 折叠状态既可能来自父组件（``card.collapsed`` —— 入池
                // 那一刻父组件把它设成 true），也可能来自用户自己点了
                // 「展开查看」。后者优先 —— null 表示「听父组件的」。
                collapsedOverride: null,
            };
        },
        computed: {
            // 折叠与否：用户点过「展开查看」就听用户的，
            // 否则听父组件的（入池之后自动折叠）。
            collapsed() {
                if (this.collapsedOverride !== null) {
                    return this.collapsedOverride;
                }
                return !!(this.card && this.card.collapsed);
            },
            percent() {
                const total = Number((this.card && this.card.total) || 0);
                const processed = Number((this.card && this.card.processed) || 0);
                if (!total) return 0;
                return Math.min(100, Math.round(processed * 100 / total));
            },
            progressText() {
                const total = Number((this.card && this.card.total) || 0);
                const processed = Number((this.card && this.card.processed) || 0);
                if (!total) return '正在抓取页面…';
                return '已处理 ' + processed + ' / ' + total + ' 张';
            },
        },
        methods: {
            startExtract() {
                if (this.busy) return;
                const url = (this.listingUrl || '').trim();
                if (!url) {
                    this.$emit('extract', { url: '', mode: this.mode, empty: true });
                    return;
                }
                this.$emit('extract', { url: url, mode: this.mode });
            },
        },
    };

    // ---- empty state (welcome screen) ----
    //
    // The panel used to open on a blank void: the header said 「图库助手」
    // and the middle was empty. Nothing told the user what the assistant
    // can actually do with their library.
    //
    // The layout follows a reference design:
    //   - a holographic orb (the "AI is ready" signal)
    //   - a centred headline
    //   - a slim list of capabilities — icon, label, chevron
    //   - the retrieval scope at the bottom, behind a hairline
    //
    // The capability list is intentionally NOT a set of cards. Cards with
    // tool badges leaked implementation details (``image_search``) and
    // pushed the composer out of sight. A flat list of plain-language
    // verbs reads faster and stays quiet.
    //
    // Clicking a capability FILLS the composer -- it does not send. The
    // user may want to edit the wording first, and an accidental send
    // would spend tokens on a half-written question.
    const EmptyState = {
        props: {
            // The headline — a short question that points at the composer.
            greeting: { type: String, default: '' },
            // The scope line: 「当前项目」/「全局主图库」.
            scopeLabel: { type: String, default: '' },
            // How many pictures are in scope.
            count: { type: Number, default: 0 },
            // True when a project (not the master library) is open.
            hasProject: { type: Boolean, default: false },
            // The project's cover pictures — up to three thumbnails.
            covers: { type: Array, default: () => [] },
            // The capabilities to offer. Each item is
            // ``{ label, prompt, paths }`` — ``paths`` is a list of
            // inline SVG path strings, ``prompt`` is the sentence that
            // lands in the composer.
            capabilities: { type: Array, default: () => [] },
        },
        emits: ['pick', 'batch'],
        template: `
            <div class="chat-empty">
                <!-- 幻彩极光琉璃光球：AI 引擎就绪的信号。canvas 实时绘制
                     （aurora-orb.js），跟着鼠标轻微转动，悬停下面的引导项
                     时会「共鸣」增亮。 -->
                <div class="chat-orb" :class="{ 'is-resonant': hoverCap }"
                     title="AI 视觉引擎已就绪">
                    <div class="chat-orb__aura"></div>
                    <div class="chat-orb__stage">
                        <canvas ref="orbCanvas" class="chat-orb__canvas"></canvas>
                    </div>
                </div>

                <!-- 居中主标题 -->
                <h2 class="chat-empty-heading">{{ greeting }}</h2>

                <!-- 极简引导列表：左侧线性图标 + 文字 + 右侧箭头。
                     点一下只是把这句话填进输入框，不直接发送。 -->
                <ul class="chat-caps" v-if="capabilities.length">
                    <li v-for="(item, index) in capabilities" :key="index">
                        <button class="chat-cap" type="button"
                                @click="onCap(item)"
                                @mouseenter="hoverCap = true"
                                @mouseleave="hoverCap = false">
                            <svg class="chat-cap__icon" viewBox="0 0 24 24"
                                 fill="none" stroke="currentColor" stroke-width="1.8"
                                 stroke-linecap="round" stroke-linejoin="round"
                                 aria-hidden="true">
                                <path v-for="(d, di) in item.paths" :key="di" :d="d"></path>
                            </svg>
                            <span class="chat-cap__label">{{ item.label }}</span>
                            <svg class="chat-cap__arrow" viewBox="0 0 24 24"
                                 fill="none" stroke="currentColor" stroke-width="1.7"
                                 stroke-linecap="round" stroke-linejoin="round"
                                 aria-hidden="true">
                                <path d="M4.5 12h15m0 0l-5.25-5.25M19.5 12l-5.25 5.25"/>
                            </svg>
                        </button>
                    </li>
                </ul>

                <!-- 检索范围：缩略图 + 范围名 + 图片数，用一条细分隔线
                     跟上面的引导列表隔开。 -->
                <div class="chat-context" v-if="hasProject || covers.length">
                    <div class="chat-context-stack" v-if="covers.length">
                        <img v-for="(cover, index) in covers" :key="cover.id || index"
                             :src="cover.url" :alt="cover.title || ''"
                             :title="cover.title || ''" loading="lazy" />
                    </div>
                    <div class="chat-context-text">
                        <span class="chat-context-label">检索范围</span>
                        <span class="chat-context-title">{{ scopeLabel || '当前项目' }}</span>
                        <span class="chat-context-count">{{ count }} 张图片</span>
                    </div>
                </div>
            </div>
        `,
        data() {
            return {
                hoverCap: false,
            };
        },
        watch: {
            // 悬停引导项时，让 canvas 光球「共鸣」增亮。
            hoverCap(on) {
                if (this._orb) this._orb.setResonant(on);
            },
        },
        mounted() {
            // 幻彩极光琉璃光球：canvas 实时绘制（aurora-orb.js）。
            //
            // 这一步不能省 —— 模板里的 <canvas ref="orbCanvas"> 只是一块
            // 空白画布，真正的极光场景是这里 mount 出来的。没有它，
            // 欢迎页就只剩一圈空的 CSS 光晕。
            const canvas = this.$refs.orbCanvas;
            const factory = window.MagpieAuroraOrb;
            if (!canvas || !factory || !factory.mount) return;

            /* 光球跟着鼠标走。
             *
             * 这一层是引擎内部的事：球心、智核、流体团、星尘、高光各按
             * 自己的景深系数朝指针偏移 —— 越靠前的层位移越大，于是形成
             * 有景深的视差，而不是整张画布平移。
             *
             * ``followSpread`` 决定响应范围（画布短边的倍数）。光球只有
             * 72px 宽，半宽 36px，4.5 倍就是 162px —— 差不多是欢迎区
             * 的一半宽。于是鼠标在欢迎区里划动时，光球从一端摆到另一端
             * 都有反应，不会远远地僵在原地。
             * ``focusRadius`` 决定进入「专注态」的半径 —— 鼠标靠近时光球
             * 提速、增亮，像是被唤醒了。
             * ``parallax`` 是总强度：引擎内部按各层景深给位移，这里放大
             * 到 1.5，让「转头」在 56px 的小球上也看得出来。
             */
            this._orb = factory.mount(canvas, {
                follow: true,
                followSpread: 4.5,
                focusRadius: 2.2,
                parallax: 1.5,
            });

            // The orb leans towards the cursor — a small parallax that
            // makes the panel feel alive.
            //
            // The listener lives on the whole welcome screen, not on the
            // orb itself: the orb is 56px wide, so a listener bound to it
            // would only fire while the cursor sat right on top of the
            // ball. Tracking the surrounding area is what makes the orb
            // feel like it is looking around at the cursor.
            //
            // ``.chat-empty`` IS the component's root element, so ``$el``
            // is already the tracking area — but keep a querySelector
            // fallback in case the template ever grows a wrapper.
            const root = this.$el;
            const area = (root && root.classList
                && root.classList.contains('chat-empty'))
                ? root
                : (root && root.querySelector
                    ? root.querySelector('.chat-empty') : null);
            const orb = area && area.querySelector('.chat-orb');
            const stage = orb && orb.querySelector('.chat-orb__stage');
            if (!area || !orb || !stage) return;
            this._orbArea = area;
            this._orbStage = stage;
            this._onOrbMove = (event) => {
                const rect = orb.getBoundingClientRect();
                const ox = rect.left + rect.width / 2;
                const oy = rect.top + rect.height / 2;
                /* Normalise against the tracking area, not a hard-coded
                   pixel count, so the lean reads the same whether the
                   panel is 360px or 420px wide. */
                const areaRect = area.getBoundingClientRect();
                const spanX = (areaRect.width || 360) * 0.42;
                const spanY = (areaRect.height || 320) * 0.34;
                const dx = (event.clientX - ox) / spanX;
                const dy = (event.clientY - oy) / spanY;
                const clamp = (n) => Math.max(-1, Math.min(1, n));
                stage.style.transform =
                    'translate(' + clamp(dx) * 4 + 'px,' + clamp(dy) * 4 + 'px)'
                    + ' rotateX(' + -clamp(dy) * 14 + 'deg) rotateY(' + clamp(dx) * 14 + 'deg)';
            };
            this._onOrbLeave = () => {
                stage.style.transform = '';
            };
            area.addEventListener('mousemove', this._onOrbMove);
            area.addEventListener('mouseleave', this._onOrbLeave);
        },
        methods: {
            /**
             * 点了一条引导。
             *
             * 大多数引导只是把一句话填进输入框；「提取亚马逊图片」
             * 不一样 —— 它要的是一张**卡片**，而卡片得由父组件插进
             * 时间线里（只有父组件知道时间线长什么样）。
             *
             * 所以这里只发一个事件，具体的活儿交给父组件。
             */
            onCap(item) {
                if (!item) return;
                if (item.action === 'batch') {
                    this.$emit('batch');
                    return;
                }
                this.$emit('pick', item.prompt);
            },
        },
        beforeUnmount() {
            // 停止 rAF —— 组件被销毁后画布不再绘制。
            if (this._orb) {
                this._orb.destroy();
                this._orb = null;
            }
            // 视差监听挂在欢迎区域上，卸载时要一起摘掉。
            const area = this._orbArea || (this.$el && this.$el.querySelector
                ? this.$el.querySelector('.chat-empty') : null);
            if (area) {
                if (this._onOrbMove) area.removeEventListener('mousemove', this._onOrbMove);
                if (this._onOrbLeave) area.removeEventListener('mouseleave', this._onOrbLeave);
            }
            this._orbArea = null;
            this._orbStage = null;
        },
    };

    // ---- media output ----
    // Reference: 99AI ``Message/Text/MediaOutput.vue:200-253``.
    const MediaOutput = {
        components: { OutputFileCard },
        props: {
            assets: { type: Array, default: () => [] },
        },
        emits: ['preview'],
        template: `
            <div class="chat-media" v-if="assets.length">
                <div class="chat-media-images" v-if="images.length">
                    <img v-for="(item, index) in images" :key="item.fileId + index"
                         class="chat-media-item" :src="item.url"
                         :alt="item.displayName || ''" loading="lazy"
                         @click="$emit('preview', item)" />
                </div>
                <div class="chat-media-files" v-if="files.length">
                    <OutputFileCard v-for="(item, index) in files" :key="item.fileId + index"
                                    :asset="item" @preview="$emit('preview', $event)" />
                </div>
            </div>
        `,
        computed: {
            images() {
                return this.assets.filter((a) => a.url && a.role !== 'intermediate'
                    && (a.mimeType || '').startsWith('image/'));
            },
            files() {
                return this.assets.filter((a) => !(a.url && a.role !== 'intermediate'
                    && (a.mimeType || '').startsWith('image/')));
            },
        },
    };

    window.MagpieChatUI = {
        esc: esc,
        renderMarkdown: renderMarkdown,
        formatDuration: formatDuration,
        formatSize: formatSize,
        OutputFileCard: OutputFileCard,
        MediaOutput: MediaOutput,
        EmptyState: EmptyState,
        BatchMedia: BatchMedia,
        BatchCard: BatchCard,
    };
})();
