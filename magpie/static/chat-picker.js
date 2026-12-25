/* 对话框内的「挑图面板」。
 *
 * 存在的原因：以前想引用一张图库里的图，唯一的办法是**先在图库网格
 * 里把它翻出来**，点「@ 引用到对话」。对话框自己没有任何挑图的入口，
 * 于是「找标签 → 找图 → 引用」这一串全都要离开对话去图库里做。
 *
 * 这个面板把整条链路搬进对话框：
 *
 *   搜索框（文件名 / 备注 / 标签全文）
 *     + 标签联想（输入前缀就有候选，标签多了不用硬翻）
 *     + 缩略图网格（每张图带自己的标签行）
 *     → 点一下就钉进输入框
 *
 * 标签的「平面列表」是这件事最大的痛点：图库标签栏只渲染前 24 个
 * （``gallery.js`` 的 ``allTags.slice(0, 24)``），标签管理面板更是
 * 把上百个标签平铺在一个 div 里，没有搜索框。这里用联想接口绕开它。
 *
 * 参考：99AI ``web/src/views/chat/components/Footer/index.vue`` 的
 * 附件区（选中即用、无需确认），以及 ``useComposerAttachmentsStore``
 * 的「按 workspace 隔离 + 状态机」思路。
 */
(function () {
    'use strict';

    if (!window.Vue) return;

    const { computed, ref, watch, nextTick } = window.Vue;

    /** 调后端接口，失败时返回 null（面板不能因为网络问题整个崩掉）。 */
    async function api(path, options) {
        try {
            const response = await fetch(path, options);
            if (!response.ok) return null;
            return await response.json();
        } catch (err) {
            return null;
        }
    }

    // ---- 挑图面板 ----
    const ImagePicker = {
        props: {
            open: { type: Boolean, default: false },
            // 已经钉住的引用 —— 面板里这些图要标出来，不让重复选。
            picked: { type: Array, default: () => [] },
            // 当前项目的文件夹 id。为 null 表示「全局主图库」。
            folderId: { type: Number, default: null },
        },
        emits: ['close', 'pick'],
        setup(props, { emit }) {
            const query = ref('');
            const tagQuery = ref('');
            const activeTags = ref([]);
            const images = ref([]);
            const total = ref(0);
            const tagSuggestions = ref([]);
            const loading = ref(false);
            const loaded = ref(false);

            // 请求序号 —— 用户连续打字时，只有最后一次的结果算数。
            let requestId = 0;
            let tagRequestId = 0;

            const pickedIds = computed(() =>
                (props.picked || []).map((item) => Number(item.id)));

            function isPicked(id) {
                return pickedIds.value.indexOf(Number(id)) >= 0;
            }

            /** 拉一次图片列表。 */
            async function loadImages() {
                const current = ++requestId;
                loading.value = true;
                const params = new URLSearchParams();
                if (query.value.trim()) params.set('q', query.value.trim());
                if (activeTags.value.length) {
                    params.set('tags', activeTags.value.join(','));
                }
                if (props.folderId != null) {
                    params.set('folder_id', String(props.folderId));
                }
                params.set('limit', '60');
                const payload = await api('/api/picker/images?' + params.toString());
                // 过期响应直接丢掉 —— 否则慢的那次会把新的结果盖掉。
                if (current !== requestId) return;
                loading.value = false;
                images.value = (payload && payload.images) || [];
                total.value = (payload && payload.total) || 0;
            }

            /** 拉一次标签联想。 */
            async function loadTags() {
                const current = ++tagRequestId;
                const params = new URLSearchParams();
                if (tagQuery.value.trim()) params.set('q', tagQuery.value.trim());
                params.set('limit', '24');
                const payload = await api('/api/picker/tags?' + params.toString());
                if (current !== tagRequestId) return;
                tagSuggestions.value = (payload && payload) || [];
            }

            function toggleTag(name) {
                const index = activeTags.value.indexOf(name);
                if (index >= 0) {
                    activeTags.value = activeTags.value.filter((item) => item !== name);
                } else {
                    activeTags.value = activeTags.value.concat([name]);
                }
                loadImages();
            }

            function isTagActive(name) {
                return activeTags.value.indexOf(name) >= 0;
            }

            /**
             * 缩略图的占位宽高比。
             *
             * 瀑布流按内容高度排版，所以图片加载前必须先占好位置，
             * 否则整列会先塌下去再被撑开（卡片乱跳）。后端给了每张图
             * 的 ``width`` / ``height``，用它们算出 ``aspect-ratio``
             * 当占位。
             *
             * 缺尺寸（老数据、SVG 之类）时退回 1:1 —— 宁可方一点，
             * 也别让整列塌成一条缝。
             */
            function ratioOf(image) {
                const w = Number(image && image.width) || 0;
                const h = Number(image && image.height) || 0;
                if (!w || !h) return { aspectRatio: '1 / 1' };
                return { aspectRatio: w + ' / ' + h };
            }

            function pick(image) {
                if (isPicked(image.id)) return;
                emit('pick', {
                    id: Number(image.id),
                    title: image.filename || ('#' + image.id),
                    url: image.url || ('/api/thumb/' + image.id + '?w=300'),
                    width: image.width,
                    height: image.height,
                    tags: image.tags || [],
                });
            }

            function clearAll() {
                activeTags.value = [];
                query.value = '';
                loadImages();
            }

            // 打开面板时拉一次图和标签。
            watch(() => props.open, (open) => {
                if (!open) return;
                query.value = '';
                tagQuery.value = '';
                activeTags.value = [];
                loaded.value = true;
                loadImages();
                loadTags();
            });

            // 搜索词变化就重新查（防抖）。
            let searchTimer = null;
            watch(query, () => {
                clearTimeout(searchTimer);
                searchTimer = setTimeout(loadImages, 260);
            });

            // 标签联想词变化就重新查（防抖更短 —— 联想要跟手）。
            let tagTimer = null;
            watch(tagQuery, () => {
                clearTimeout(tagTimer);
                tagTimer = setTimeout(loadTags, 180);
            });

            // 项目范围变了（用户在图库里切换了项目）也要重查。
            watch(() => props.folderId, () => {
                if (props.open) loadImages();
            });

            return {
                query, tagQuery, activeTags, images, total, tagSuggestions,
                loading, loaded, pickedIds,
                loadImages, loadTags, toggleTag, isTagActive, isPicked,
                pick, clearAll, ratioOf,
            };
        },
        template: `
            <div class="chat-picker" v-if="open" @click.stop>
                <div class="chat-picker__head">
                    <span class="chat-picker__title">从图库选图</span>
                    <span class="chat-picker__count" v-if="total">{{ total }} 张</span>
                    <button type="button" class="chat-picker__close"
                            title="关闭" @click="$emit('close')">×</button>
                </div>

                <div class="chat-picker__searchrow">
                    <svg class="chat-picker__searchicon" viewBox="0 0 24 24"
                         fill="none" stroke="currentColor" stroke-width="2"
                         stroke-linecap="round" aria-hidden="true">
                        <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
                    </svg>
                    <input type="search" class="chat-picker__search"
                           placeholder="搜索文件名、备注、标签…" v-model="query" />
                </div>

                <div class="chat-picker__tagrow">
                    <input type="search" class="chat-picker__taginput"
                           placeholder="按标签筛选…" v-model="tagQuery" />
                    <div class="chat-picker__tags" v-if="tagSuggestions.length">
                        <button type="button" class="chat-picker__tag"
                                v-for="tag in tagSuggestions" :key="tag.name"
                                :class="{ 'is-on': isTagActive(tag.name) }"
                                @click="toggleTag(tag.name)">
                            <span>{{ tag.name }}</span>
                            <span class="chat-picker__tagcount">{{ tag.count }}</span>
                        </button>
                    </div>
                </div>

                <div class="chat-picker__active" v-if="activeTags.length">
                    <span class="chat-picker__activetag" v-for="name in activeTags" :key="name">
                        <span>{{ name }}</span>
                        <button type="button" @click="toggleTag(name)">×</button>
                    </span>
                    <button type="button" class="chat-picker__clear"
                            @click="clearAll">清空筛选</button>
                </div>

                <div class="chat-picker__grid" v-if="images.length">
                    <button type="button" class="chat-picker__cell"
                            v-for="image in images" :key="image.id"
                            :class="{ 'is-on': isPicked(image.id) }"
                            :title="image.filename"
                            @click="pick(image)">
                        <!-- 图片加载前按它自己的宽高预留位置。
                         *
                         * 瀑布流是按内容高度排版的：格子有多高，图片就占多高。
                         * 图片还没加载时高度是 0，那一列会先塌下去，图片
                         * 到位时整列又往下撑 —— 看起来就是「卡片乱跳」。
                         *
                         * 给出宽高比做占位，图一到位高度就正好对上，
                         * 不会错位。加载完之后浏览器会按图片的内在比例
                         * 接管，所以横图扁、竖图长，一列下来自然错落。
                         *
                         * （注意：模板字符串是反引号包裹的，这里不能出现
                         *   反引号，否则会提前结束模板。） -->
                        <img :src="image.url" alt="" loading="lazy"
                             :style="ratioOf(image)" />
                        <span class="chat-picker__cellname">{{ image.filename }}</span>
                        <span class="chat-picker__celltags" v-if="image.tags && image.tags.length">
                            <span class="chat-picker__celltag"
                                  v-for="tag in image.tags.slice(0, 3)" :key="tag">{{ tag }}</span>
                        </span>
                        <span class="chat-picker__tick" v-if="isPicked(image.id)" aria-hidden="true">
                            <svg viewBox="0 0 24 24" width="10" height="10"
                                 fill="none" stroke="currentColor" stroke-width="3.4"
                                 stroke-linecap="round" stroke-linejoin="round">
                                <path d="M20 6 9 17l-5-5"/>
                            </svg>
                        </span>
                    </button>
                </div>

                <div class="chat-picker__empty" v-else-if="!loading">
                    <template v-if="query || activeTags.length">没有匹配的图片</template>
                    <template v-else>图库里还没有图片</template>
                </div>

                <div class="chat-picker__loading" v-if="loading">检索中…</div>
            </div>
        `,
    };

    // ---- 检索结果图卡 ----
    //
    // 助手检索图库之后，结果以前是一堆纯文本行（`#12 | chair.png | ...`）。
    // 用户没法「看着选」—— 只能从 id 里猜哪张是自己要的。
    //
    // 这里把 ``image_search`` 返回的资产渲染成缩略图网格，每张带自己的
    // 标签，点一下就「引用到对话」。这样「模型找图 → 用户挑中 → 直接
    // 追问」这条链路不用离开对话。
    const SearchResults = {
        props: {
            assets: { type: Array, default: () => [] },
        },
        emits: ['preview', 'reference'],
        setup(props, { emit }) {
            // 只渲染缩略图（读工具的结果是图片；写工具的产物也可能是，
            // 但那些已经被别的路径处理过了）。
            const images = computed(() =>
                (props.assets || []).filter((asset) =>
                    asset && asset.url
                    && (asset.mimeType || '').startsWith('image/')));

            function tagsOf(asset) {
                return (asset && asset.meta && asset.meta.tags) || [];
            }

            function reference(asset) {
                emit('reference', {
                    id: Number(asset.fileId),
                    title: asset.displayName || ('#' + asset.fileId),
                    url: asset.url,
                });
            }

            return { images, tagsOf, reference };
        },
        template: `
            <div class="chat-search-results" v-if="images.length">
                <button type="button" class="chat-search-cell"
                        v-for="asset in images" :key="asset.fileId"
                        :title="asset.displayName"
                        @click="reference(asset)">
                    <img :src="asset.url" alt="" loading="lazy" />
                    <span class="chat-search-cell__name">{{ asset.displayName }}</span>
                    <span class="chat-search-cell__tags" v-if="tagsOf(asset).length">
                        <span class="chat-search-cell__tag"
                              v-for="tag in tagsOf(asset).slice(0, 3)"
                              :key="tag">{{ tag }}</span>
                    </span>
                    <span class="chat-search-cell__action">引用</span>
                </button>
            </div>
        `,
    };

    window.MagpieChatUI.ImagePicker = ImagePicker;
    window.MagpieChatUI.SearchResults = SearchResults;
})();
