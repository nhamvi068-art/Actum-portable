/* 对话面板的 Vue3 组件 —— 输入区、附件、历史抽屉。
 *
 * 参考位置：
 * - 输入框：99AI ``web/src/views/chat/components/Footer/index.vue``
 * - 附件逻辑：99AI ``components/Footer/useComposerFiles.ts``
 * - 附件预览：99AI ``components/Footer/components/FilePreview.vue``
 * - 会话列表：99AI ``components/Sider/List.vue:235-352``
 */
(function () {
    'use strict';

    if (!window.Vue) return;

    const { computed, ref, watch, nextTick, onMounted, onUnmounted } = window.Vue;
    const UI = window.MagpieChatUI || {};

    // ---- 待发送附件 ----
    const Attachments = {
        props: {
            attachments: { type: Array, default: () => [] },
        },
        emits: ['remove', 'retry'],
        template: `
            <div class="chat-attachments" v-if="attachments.length">
                <div class="chat-attachment" v-for="item in attachments" :key="item.token"
                     :class="{ 'is-failed': item.failed }">
                    <img v-if="item.previewUrl" :src="item.previewUrl" alt="" />
                    <span class="chat-attachment-name">{{ item.filename }}</span>
                    <span class="chat-attachment-spinner" v-if="item.uploading"></span>
                    <button class="chat-attachment-retry" v-if="item.failed"
                            title="重试上传" @click="$emit('retry', item)">重试</button>
                    <button class="chat-attachment-remove" title="移除附件"
                            @click="$emit('remove', item)">×</button>
                </div>
            </div>
        `,
    };

    // ---- 输入区 ----
    const Composer = {
        components: { Attachments: Attachments, ImagePicker: UI.ImagePicker },
        props: {
            // ``v-model`` on a component binds ``modelValue`` and listens for
            // ``update:modelValue`` in Vue 3 -- the prop and event names have
            // to match exactly or the binding silently does nothing.
            modelValue: { type: String, default: '' },
            modelName: { type: String, default: '' },
            sending: { type: Boolean, default: false },
            attachments: { type: Array, default: () => [] },
            // The gallery pictures pinned into the composer. A LIST --
            // the user can pin as many as they want and they all go out
            // with the next message.
            references: { type: Array, default: () => [] },
            // 批量画布的**基准主图** id（如果有）。
            //
            // 主图在画布上是「图1」—— 提示词里的 [图1] 指的是它。
            // 输入栏的引用胶囊上给它一个「图1」角标，用户才认得出
            // 哪张是主图、哪张只是普通参考图。
            mainImageId: { type: Number, default: null },
            skills: { type: Array, default: () => [] },
            selectedSkills: { type: Array, default: () => [] },
            // 当前项目（文件夹）id —— 挑图面板据此把范围锁在项目里。
            folderId: { type: Number, default: null },
            placeholder: { type: String, default: '输入消息，Enter 发送，Shift+Enter 换行' },
        },
        emits: ['update:modelValue', 'send', 'stop', 'attach', 'remove-attachment',
                'retry-attachment', 'remove-reference', 'clear-references',
                'pick-file', 'paste-files',
                'drop-files', 'preview-reference', 'toggle-skill', 'open-skills',
                'create-skill', 'toggle-favorite', 'rename-skill', 'open-studio', 'pick-image'],
        setup(props, { emit }) {
            const textarea = ref(null);
            const fileInput = ref(null);
            const dragging = ref(false);
            const skillOpen = ref(false);
            const skillQuery = ref('');
            // 「通用」/「收藏我的」——the two groups the picker shows.
            const skillTab = ref('general');
            // 挑图面板（从图库里选图钉到输入框）。
            const pickerOpen = ref(false);
            // The skill popover is teleported to <body>, so it cannot be
            // positioned by CSS alone -- it needs the button's viewport
            // rect. These two hold the pieces of that.
            const skillBtn = ref(null);
            const popEl = ref(null);
            const popStyle = ref({});
            // 正在就地改名的技能（目录名）。空串表示没有在改。
            const renamingSkill = ref('');
            // 那个输入框里用户已经敲进去的字。
            const renameText = ref('');

            // Where the popover goes: the skill BUTTON's rect, not the
            // whole input bar's.
            //
            // It opens UPWARD (the composer sits at the bottom of the
            // panel, so there is no room below it).
            //
            // Horizontally it grows to the LEFT of the button: the
            // button is the last one in the tool row, so it sits right
            // against the panel's right edge -- a menu that opened to
            // the right would run off the screen. Its RIGHT edge is
            // aligned with the button's right edge, so it reads as a
            // menu growing out of the button the user clicked.
            function updatePopPosition() {
                const btn = skillBtn.value;
                const pop = popEl.value;
                if (!btn || !pop) return;
                const rect = btn.getBoundingClientRect();
                const margin = 8;
                const gap = 6;
                const width = pop.offsetWidth;
                const height = pop.offsetHeight;

                // Right-aligned with the button, falling back to
                // left-aligned when that would push the menu off the
                // left edge of the window.
                let left = rect.right - width;
                if (left < margin) {
                    left = Math.min(rect.left, window.innerWidth - width - margin);
                }
                left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));

                // Above the button. If there is not enough room above,
                // drop it below instead -- the composer is at the very
                // bottom, so below means over the input card, which is
                // still on screen.
                let top = rect.top - gap - height;
                if (top < margin) {
                    top = rect.bottom + gap;
                }

                popStyle.value = {
                    position: 'fixed',
                    left: Math.round(left) + 'px',
                    top: Math.round(top) + 'px',
                };
            }

            /**
             * Position the popover, and keep correcting it for a moment.
             *
             * The assistant panel animates with ``transform: translateX``
             * over ~240ms. While that runs, the skill button is sliding
             * across the screen -- so a measurement taken during the
             * animation is wrong, and the popover ends up hanging off
             * where the button USED to be.
             *
             * Re-measuring over the next ~300ms settles it on the
             * button's final position. ``setTimeout`` drives the loop
             * rather than ``requestAnimationFrame``: rAF only fires when
             * the page is actually painting, and a backgrounded or
             * headless tab never paints -- there the correction would
             * silently never happen and the popover would stay where
             * the first (wrong) measurement put it.
             */
            function positionPopover() {
                updatePopPosition();
                let ticks = 0;
                const settle = () => {
                    if (!skillOpen.value) return;
                    updatePopPosition();
                    ticks += 1;
                    // ~20ms x 16 is a bit over 300ms.
                    if (ticks < 16) {
                        setTimeout(settle, 20);
                    }
                };
                setTimeout(settle, 20);
            }

            function togglePicker() {
                pickerOpen.value = !pickerOpen.value;
                if (pickerOpen.value) skillOpen.value = false;
            }

            function closePicker() {
                pickerOpen.value = false;
            }

            function onPickImage(image) {
                emit('pick-image', image);
            }

            function resize() {
                const el = textarea.value;
                if (!el) return;
                el.style.height = 'auto';
                el.style.height = Math.min(el.scrollHeight, 160) + 'px';
            }

            function onInput(event) {
                emit('update:modelValue', event.target.value);
                resize();
            }

            function onKeydown(event) {
                if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    submit();
                }
            }

            function submit() {
                if (props.sending) return;
                const text = (props.modelValue || '').trim();
                if (!text && !props.attachments.length && !props.references.length) return;
                emit('send');
            }

            function pickFile() {
                if (fileInput.value) fileInput.value.click();
            }

            function onFileChange(event) {
                const files = event.target.files;
                if (files && files.length) emit('pick-file', Array.from(files));
                event.target.value = '';
            }

            function onPaste(event) {
                const items = event.clipboardData && event.clipboardData.items;
                if (!items) return;
                const files = [];
                for (const item of items) {
                    if (item.kind === 'file' && item.type.indexOf('image/') === 0) {
                        const file = item.getAsFile();
                        if (file) files.push(file);
                    }
                }
                if (files.length) {
                    event.preventDefault();
                    emit('paste-files', files);
                }
            }

            function onDrop(event) {
                event.preventDefault();
                dragging.value = false;
                const files = event.dataTransfer && event.dataTransfer.files;
                if (files && files.length) emit('drop-files', Array.from(files));
            }

            function onDragOver(event) {
                event.preventDefault();
                dragging.value = true;
            }

            function onDragLeave() {
                dragging.value = false;
            }

            watch(() => props.modelValue, () => nextTick(resize));

            // The send button only lights up when there is something to send
            // — same rule the canvas composer follows.
            const canSend = computed(() => {
                if (props.sending) return false;
                if ((props.modelValue || '').trim()) return true;
                return props.attachments.length > 0 || props.references.length > 0;
            });

            // The skills that match what the user typed in the picker.
            const visibleSkills = computed(() => {
                const keyword = (skillQuery.value || '').trim().toLowerCase();
                if (!keyword) return props.skills || [];
                return (props.skills || []).filter((skill) =>
                    String(skill.name || '').toLowerCase().includes(keyword) ||
                    String(skill.displayName || '').toLowerCase().includes(keyword) ||
                    String(skill.title || '').toLowerCase().includes(keyword) ||
                    String(skill.description || '').toLowerCase().includes(keyword));
            });

            // Whether the user is searching. A search ignores the group
            // filter — otherwise a favorited skill would be unfindable
            // while the 「通用」tab is active.
            const hasKeyword = computed(() =>
                !!(skillQuery.value || '').trim());

            // The three groups the left rail of the picker shows:
            // 「收藏我的」/「通用」/「全部」.
            //
            // **搜索横跨所有分组** —— 搜出来的结果不该被当前分组挡住。
            // 用户搜「批量」却因为那个技能被收藏了而看到「没有匹配的
            // 技能」，那是分组在跟搜索打架。
            //
            // 所以：有关键词时，三个分组都给同一批结果（按分组过滤的
            // 那层只在没有关键词时生效）。
            const generalSkills = computed(() => {
                const all = visibleSkills.value || [];
                if (skillTab.value !== 'general') return [];
                if (hasKeyword.value) return all;
                return all.filter((skill) => !skill.favorite);
            });

            const favoriteSkills = computed(() => {
                const all = visibleSkills.value || [];
                if (skillTab.value !== 'favorite') return [];
                if (hasKeyword.value) return all;
                return all.filter((skill) => skill.favorite);
            });

            // 「全部」列出所有技能，不分组。
            const allSkills = computed(() => {
                const all = visibleSkills.value || [];
                if (skillTab.value !== 'all') return [];
                return all;
            });

            // The list actually rendered: the active tab's group.
            const listedSkills = computed(() => {
                if (skillTab.value === 'favorite') return favoriteSkills.value;
                if (skillTab.value === 'all') return allSkills.value;
                return generalSkills.value;
            });

            // The popover is ``position: fixed`` with its top edge pinned
            // by an inline style. Its **height** comes from the content —
            // so when the list gets shorter (a search that matches one
            // skill) or taller (clearing the search), the pinned top
            // stays put and the popover drifts away from the button.
            //
            // Re-measure after every change that can alter the height:
            // the search box, the group tabs, and the skill list itself
            // (the store broadcasts when another window changes a skill).
            watch([skillQuery, skillTab, listedSkills], () => {
                if (skillOpen.value) nextTick(updatePopPosition);
            }, { deep: true });

            // The same for the skill list coming from the server.
            watch(() => (props.skills || []).length, () => {
                if (skillOpen.value) nextTick(updatePopPosition);
            });

            // 名字变成输入框之后那一行变高了，弹层要重新贴一次按钮。
            watch(renamingSkill, () => {
                if (skillOpen.value) nextTick(updatePopPosition);
            });

            // How many skills each rail entry holds — the badge next to
            // the entry. 「全部」is the total, so it never needs a badge.
            function tabCount(tab) {
                const all = props.skills || [];
                if (tab === 'favorite') return all.filter((skill) => skill.favorite).length;
                if (tab === 'general') return all.filter((skill) => !skill.favorite).length;
                return all.length;
            }

            function isSkillSelected(name) {
                return (props.selectedSkills || []).indexOf(name) >= 0;
            }

            // The cover of a skill, if it has one. A missing cover falls
            // back to the first letter of its title.
            function skillCover(skill) {
                return skill && skill.cover ? skill.cover : '';
            }

            /**
             * The name shown on the list row.
             *
             * ``displayName`` is the Chinese name the user set; it wins over
             * the frontmatter title. The English folder name stays as the
             * id under it.
             */
            function skillLabel(skill) {
                if (!skill) return '';
                return skill.displayName || skill.title || skill.name || '';
            }

            function skillInitial(skill) {
                return String(skillLabel(skill) || '?').trim().charAt(0) || '?';
            }

            /**
             * The label of a picked skill, by its folder name.
             *
             * The chips above the input show the Chinese name — the user
             * picked a skill by the name they see, not by its directory.
             */
            function skillLabelFor(name) {
                const skill = (props.skills || []).find((item) => item.name === name);
                return skillLabel(skill) || name;
            }

            /**
             * 点一行：选中 / 取消选中这个技能。
             *
             * 但**正在改名的那一行不响应** —— 用户在输入框里打字，
             * 顺手点一下行内的空白处不该把技能选上（更不该把面板关了）。
             */
            function onItemClick(name) {
                if (renamingSkill.value === name) return;
                toggleSkill(name);
            }

            function toggleSkill(name) {
                emit('toggle-skill', name);
                // 选中就收起 —— 技能是「选完即用」的：用户挑一个技能
                // 是为了马上用它，不是在列表里慢慢翻。菜单留着挡住输入栏，
                // 下一步（打字或发送）反而做不了。
                skillOpen.value = false;
            }

            function toggleFavorite(name) {
                emit('toggle-favorite', name);
            }

            /**
             * 「改成中文名」：给技能设一个中文显示名。
             *
             * 目录名（``name``）是路径，必须是英文的安全标识 —— 这里改的
             * 是**显示名**，只影响界面上那一行字，不动磁盘上的目录。
             *
             * ── 为什么就地编辑，不再弹框 ────────────────────────────
             *
             * 以前这里弹一个对话框（``MagpiePrompt``），改完要再点一次
             * 「确定」。但改名的对象就在眼前 —— 弹框把列表盖住，用户
             * 看不到自己改的是哪一个技能。现在名字**就地变成一个输入
             * 框**：回车保存，Esc 取消，点别处也保存。
             */
            function startRename(name) {
                const skill = (props.skills || []).find((item) => item.name === name);
                if (!skill) return;
                // Seed the field with the name the user sees, so they edit
                // what's on screen rather than typing from scratch.
                renamingSkill.value = name;
                renameText.value = skill.displayName || skill.title || '';
                nextTick(() => {
                    // 弹层被 teleport 到 <body>，所以输入框不在组件的
                    // 挂载点里 —— 得去弹层自己里面找。
                    const pop = popEl.value;
                    const input = (pop && pop.querySelector)
                        ? pop.querySelector('.chat-skill-pop__nameinput')
                        : null;
                    if (!input) return;
                    input.focus();
                    try { input.setSelectionRange(input.value.length, input.value.length); }
                    catch (_e) { /* noop */ }
                });
            }

            function cancelRename() {
                renamingSkill.value = '';
                renameText.value = '';
            }

            /** 把就地编辑的结果写回服务器（真正的写入由父组件执行）。 */
            function commitRename(name) {
                const text = String(renameText.value || '').trim();
                renamingSkill.value = '';
                renameText.value = '';
                // 空名字 = 取消。以前用对话框的时候，空输入等同于
                // 「取消」，这里保持一致 —— 别把用户的中文名清掉。
                if (!text) return;
                emit('rename-skill', name, text);
            }

            /**
             * 输入框里的按键。
             *
             * 这一段必须是**一个**处理函数，不能用 ``@keydown.enter`` /
             * ``@keydown.esc`` 两个修饰符 —— 因为这一行外面还挂着
             * ``@keydown.space="toggleSkill"``（空格=选中技能）。修饰符
             * 只会拦住自己那一个键，空格照样冒泡上去，用户打一个空格就
             * 把技能选上了，还顺手把面板关了。
             */
            function onRenameKeydown(event, name) {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    commitRename(name);
                    return;
                }
                if (event.key === 'Escape') {
                    event.preventDefault();
                    cancelRename();
                }
            }

            /** 输入框失焦 —— 当作保存，别让用户改了字却丢掉。 */
            function blurRename(name) {
                if (renamingSkill.value !== name) return;
                commitRename(name);
            }

            function toggleSkillPanel() {
                skillOpen.value = !skillOpen.value;
                if (skillOpen.value) {
                    skillQuery.value = '';
                    skillTab.value = 'general';
                    // The popover has to be measured AFTER it is in the
                    // DOM, otherwise its width/height are 0 and it lands
                    // in the wrong place.
                    nextTick(positionPopover);
                }
            }

            function closeSkillPanel() {
                skillOpen.value = false;
            }

            // Clicking outside the popover closes it. The popover lives in
            // <body> (teleported), so this cannot be a CSS-only concern.
            function onDocumentPointerDown(event) {
                if (!skillOpen.value) return;
                const pop = popEl.value;
                const btn = skillBtn.value;
                const inside = (pop && pop.contains(event.target))
                    || (btn && btn.contains(event.target));
                // 正在改名时点外面 —— 先把名字存下来，再收面板。
                // （失焦不一定触发：面板被移除时输入框就没了。）
                if (!inside && renamingSkill.value) {
                    commitRename(renamingSkill.value);
                }
                if (inside) return;
                skillOpen.value = false;
            }

            // Escape closes it too -- the same rule every other overlay
            // in this app follows.
            function onDocumentKeydown(event) {
                if (event.key !== 'Escape' || !skillOpen.value) return;
                // 正在改名时，Esc 属于那个输入框（取消改名），不该
                // 把整个面板一起关掉。这个监听是 capture 阶段的，
                // 比输入框自己的处理先跑，所以在这里挡一下。
                const target = event.target;
                if (target && target.closest
                    && target.closest('.chat-skill-pop__nameinput')) {
                    return;
                }
                skillOpen.value = false;
            }

            // 「创建」：在按钮下方弹出一个下拉菜单（AI 对话创建 /
            // 导入已有 Skill）。
            //
            // 菜单挂在这个按钮上，而不是居中的模态弹窗 —— 用户不用
            // 跳到屏幕中间去找那两个入口。技能面板**不关**：菜单就浮在
            // 面板上方，两个叠着才看得清上下文。
            //
            // 事件对象带来自 ``event.currentTarget``，就是被点的那个
            // 按钮 —— 菜单要贴着它长，所以把它当载荷传上去。
            function openCreator(event) {
                emit('create-skill', event && event.currentTarget);
            }

            // 「全部」：一个按钮同时做两件事 —— 打开新的技能面板
            // （里面有「创建技能」和「管理技能」两个入口）。它原先叫
            // 「创作与管理」，现在按需求改名并移到了弹层右上角。
            function openStudio() {
                skillOpen.value = false;
                emit('open-studio');
            }

            // The popover follows the button: a scroll or a resize moves
            // the button, so the popover has to move with it.
            function onViewportChange() {
                if (skillOpen.value) updatePopPosition();
            }

            onMounted(() => {
                document.addEventListener('pointerdown', onDocumentPointerDown, true);
                document.addEventListener('keydown', onDocumentKeydown, true);
                window.addEventListener('resize', onViewportChange);
                window.addEventListener('scroll', onViewportChange, true);
            });

            onUnmounted(() => {
                document.removeEventListener('pointerdown', onDocumentPointerDown, true);
                document.removeEventListener('keydown', onDocumentKeydown, true);
                window.removeEventListener('resize', onViewportChange);
                window.removeEventListener('scroll', onViewportChange, true);
            });

            /**
             * 这张引用是不是**基准主图**（画布上的「图1」）。
             *
             * 主图要给个角标 —— 提示词里的「[图1]」指的是它，用户得
             * 认得出输入栏里哪颗缩略图是主图。
             */
            function isMainImage(ref) {
                if (!ref || !props.mainImageId) return false;
                return Number(ref.id) === Number(props.mainImageId);
            }

            return {
                textarea, fileInput, dragging, canSend,
                resize, onInput, onKeydown, submit,
                pickFile, onFileChange, onPaste, onDrop, onDragOver, onDragLeave,
                skillOpen, skillQuery, skillTab,
                skillBtn, popEl, popStyle, updatePopPosition, positionPopover,
                generalSkills, favoriteSkills, allSkills, listedSkills,
                isSkillSelected, skillCover, skillInitial, skillLabel, skillLabelFor, tabCount,
                renamingSkill, renameText,
                toggleSkill, onItemClick, toggleFavorite,
                startRename, cancelRename, commitRename, blurRename, onRenameKeydown,
                toggleSkillPanel, closeSkillPanel, openCreator, openStudio,
                pickerOpen, togglePicker, closePicker, onPickImage,
                isMainImage,
            };
        },
        template: `
            <div class="chat-composer" :class="{ 'is-dragging': dragging }"
                 @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
                <div class="chat-refs" v-if="references.length">
                    <div class="chat-ref" v-for="ref in references" :key="ref.id"
                         :class="{ 'is-main': isMainImage(ref) }">
                        <!-- 缩略图**保留** —— 用户得一眼看出自己带了哪几张图，
                             光看 #id 和文件名认不出来。点一下能放大。 -->
                        <div class="chat-ref-main">
                            <img :src="ref.url" alt="" title="点击放大"
                                 @click="$emit('preview-reference', ref)" />
                            <!-- 基准主图标一个「图1」角标 —— 提示词里的
                                 [图1] 就是它，用户得认得出来。 -->
                            <span class="chat-ref-badge" v-if="isMainImage(ref)"
                                  title="基准主图 · 图1">图1</span>
                            <span class="chat-ref-id">#{{ ref.id }}</span>
                            <span class="chat-ref-name">{{ ref.title }}</span>
                        </div>
                        <button class="chat-ref-clear" title="移除引用"
                                @click="$emit('remove-reference', ref.id)">×</button>
                    </div>
                    <button class="chat-ref-clear-all" title="清空所有引用"
                            v-if="references.length > 1"
                            @click="$emit('clear-references')">全部清空</button>
                </div>

                <Attachments :attachments="attachments"
                             @remove="$emit('remove-attachment', $event)"
                             @retry="$emit('retry-attachment', $event)" />

                <div class="chat-skill-chips" v-if="selectedSkills.length">
                    <span class="chat-skill-chip" v-for="name in selectedSkills" :key="name">
                        <span>{{ skillLabelFor(name) }}</span>
                        <button class="chat-skill-chip__remove" title="取消这个技能"
                                @click="toggleSkill(name)">×</button>
                    </span>
                </div>

                <div class="chat-composer-card">
                    <textarea ref="textarea" class="chat-input" rows="1"
                              :value="modelValue" :placeholder="placeholder"
                              @input="onInput" @keydown="onKeydown" @paste="onPaste"></textarea>
                    <div class="chat-composer-foot">
                        <div class="chat-composer-foot-start">
                            <button class="chat-attach-btn" title="添加参考图"
                                    aria-label="添加参考图"
                                    @click="pickFile">
                                <svg class="chat-attach-plus" viewBox="0 0 24 24"
                                     fill="none" stroke="currentColor" stroke-width="1.9"
                                     stroke-linecap="round" aria-hidden="true">
                                    <path d="M12 5v14"/><path d="M5 12h14"/>
                                </svg>
                            </button>
                            <!-- 「从图库选图」：不用离开对话就能挑图库里的图。
                                 以前唯一的入口是在图库网格里点「@ 引用到对话」
                                 —— 那意味着要先在图库里把图翻出来。 -->
                            <button class="chat-library-btn" type="button"
                                    :class="{ 'is-active': pickerOpen }"
                                    title="从图库选图"
                                    aria-label="从图库选图"
                                    @click="togglePicker">
                                <svg class="chat-library-btn__icon" viewBox="0 0 24 24"
                                     fill="none" stroke="currentColor" stroke-width="1.9"
                                     stroke-linecap="round" stroke-linejoin="round"
                                     aria-hidden="true">
                                    <rect x="3" y="4" width="18" height="16" rx="2"/>
                                    <circle cx="8.5" cy="9.5" r="1.6"/>
                                    <path d="m21 16-4.5-4.5L7 20"/>
                                </svg>
                            </button>
                            <button class="chat-skill-btn" id="chatSkillBtn" type="button"
                                    ref="skillBtn"
                                    :class="{ 'is-active': selectedSkills.length }"
                                    :title="selectedSkills.length
                                        ? ('已选技能：' + selectedSkills.map(skillLabelFor).join('、'))
                                        : '选择要使用的技能'"
                                    :aria-label="selectedSkills.length
                                        ? ('技能（已选 ' + selectedSkills.length + ' 个）')
                                        : '技能'"
                                    @click="toggleSkillPanel">
                                <svg class="chat-skill-btn__icon" viewBox="0 0 24 24"
                                     fill="none" stroke="currentColor" stroke-width="1.9"
                                     stroke-linecap="round" stroke-linejoin="round"
                                     aria-hidden="true">
                                    <rect x="3" y="3" width="7" height="7" rx="1.5"/>
                                    <rect x="14" y="3" width="7" height="7" rx="1.5"/>
                                    <rect x="3" y="14" width="7" height="7" rx="1.5"/>
                                    <rect x="14" y="14" width="7" height="7" rx="1.5"/>
                                </svg>
                                <span class="chat-skill-btn__badge" v-if="selectedSkills.length">{{ selectedSkills.length }}</span>
                            </button>
                        </div>
                        <div class="chat-composer-foot-end">
                            <span class="chat-model-badge"
                                  :class="{ 'chat-model-badge--empty': !modelName }"
                                  :title="modelName ? ('当前模型：' + modelName) : '未配置文本模型，请到「设置 → 模型预设 → 文本」配置'">{{ modelName || '未配置模型' }}</span>
                            <!-- 注意这里 submit() 的括号 —— 不能省。
                                 写成 : submit（不加括号）时，Vue 会把它
                                 当成属性访问：取到 submit 这个函数对象
                                 本身然后丢掉，函数体永远不会执行。
                                 所以按钮点下去毫无反应，而回车能发
                                 （回车走 onKeydown，里面是真正的
                                 submit() 调用）。

                                 （注意：模板字符串是反引号包裹的，这里不能
                                   出现反引号，否则会提前结束模板。） -->
                            <button class="chat-send"
                                    :class="{ 'is-ready': canSend, 'is-loading': sending }"
                                    :disabled="!canSend && !sending"
                                    :title="sending ? '生成中，点击停止' : '发送'"
                                    @click="sending ? $emit('stop') : submit()">
                                <span v-if="sending" class="chat-send__spinner"></span>
                                <svg v-else class="chat-send__icon" viewBox="0 0 24 24"
                                     fill="none" stroke="currentColor" stroke-width="2.2"
                                     stroke-linecap="round" stroke-linejoin="round"
                                     aria-hidden="true">
                                    <path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>
                                </svg>
                            </button>
                        </div>
                    </div>
                </div>

                <!-- The skill picker. It is TELEPORTED to <body>: the
                     assistant panel is only ~400px wide and clips its
                     overflow, so a popover anchored inside it would be
                     cut off. Teleporting also lets the popover be
                     positioned against the **button** (see
                     updatePopPosition) instead of the whole input
                     bar. -->
                <Teleport to="body">
                <div class="chat-skill-pop" v-if="skillOpen"
                     ref="popEl" :style="popStyle"
                     @click.stop>
                    <div class="chat-skill-pop__head">
                        <span class="chat-skill-pop__title">Skill</span>
                        <span class="chat-skill-pop__spacer"></span>
                        <button type="button" class="chat-skill-pop__create"
                                title="创建一个新技能" @click="openCreator($event)">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                 stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                                <path d="M12 5v14"/><path d="M5 12h14"/>
                            </svg>
                            <span>创建</span>
                        </button>
                        <!-- 「创作与管理」改成的「全部」：它跟「创建」并排放在
                             右上角，图标去掉了，只留文字。 -->
                        <button type="button" class="chat-skill-pop__create"
                                title="全部技能" @click="openStudio">
                            <span>全部</span>
                        </button>
                    </div>

                    <!-- The three groups the skills are filed under. They
                         used to be a rail down the LEFT side, which made
                         the popover a two-column panel; now they are a
                         single row of tabs above the list.

                         Each tab carries a count — without it the user
                         cannot tell whether 「收藏我的」is empty or just
                         not the tab they are on. -->
                    <div class="chat-skill-pop__tabs">
                        <button type="button" class="chat-skill-pop__tab"
                                :class="{ 'is-active': skillTab === 'general' }"
                                @click="skillTab = 'general'">通用<span
                                class="chat-skill-pop__tabcount">{{ tabCount('general') }}</span></button>
                        <button type="button" class="chat-skill-pop__tab"
                                :class="{ 'is-active': skillTab === 'favorite' }"
                                @click="skillTab = 'favorite'">收藏我的<span
                                class="chat-skill-pop__tabcount">{{ tabCount('favorite') }}</span></button>
                        <button type="button" class="chat-skill-pop__tab"
                                :class="{ 'is-active': skillTab === 'all' }"
                                @click="skillTab = 'all'">全部<span
                                class="chat-skill-pop__tabcount">{{ tabCount('all') }}</span></button>
                    </div>

                    <div class="chat-skill-pop__searchrow">
                        <svg class="chat-skill-pop__searchicon" viewBox="0 0 24 24"
                             fill="none" stroke="currentColor" stroke-width="2"
                             stroke-linecap="round" aria-hidden="true">
                            <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
                        </svg>
                        <input type="search" class="chat-skill-pop__search"
                               placeholder="搜索 Skill" v-model="skillQuery" />
                    </div>

                    <div class="chat-skill-pop__list">
                        <!-- The row is a div with role="button", not a
                             real button: it contains the star and the
                             rename buttons, and HTML forbids interactive
                             elements inside a button. Nested buttons also
                             misbehave — clicking the inner one fires the
                             outer one too. -->
                        <div class="chat-skill-pop__item"
                             v-for="skill in listedSkills" :key="skill.name"
                             :class="{ 'is-on': isSkillSelected(skill.name),
                                       'is-renaming': renamingSkill === skill.name }"
                             role="button" tabindex="0"
                             :aria-pressed="isSkillSelected(skill.name) ? 'true' : 'false'"
                             @click="onItemClick(skill.name)"
                             @keydown.enter.prevent="onItemClick(skill.name)"
                             @keydown.space.prevent="onItemClick(skill.name)">
                            <span class="chat-skill-pop__cover">
                                <img v-if="skillCover(skill)" :src="skillCover(skill)" alt="" />
                                <template v-else>{{ skillInitial(skill) }}</template>
                            </span>
                            <span class="chat-skill-pop__text">
                                <!-- 正在改名时：名字就地变成一个输入框，
                                     不用弹框把列表盖住。 -->
                                <input v-if="renamingSkill === skill.name"
                                       type="text"
                                       class="chat-skill-pop__nameinput"
                                       v-model="renameText"
                                       placeholder="中文名"
                                       maxlength="64"
                                       autocomplete="off"
                                       aria-label="技能的中文名"
                                       @click.stop
                                       @keydown.stop="onRenameKeydown($event, skill.name)"
                                       @blur="blurRename(skill.name)" />
                                <span class="chat-skill-pop__name" v-else>{{ skillLabel(skill) }}</span>
                                <span class="chat-skill-pop__id">/{{ skill.name }}</span>
                                <span class="chat-skill-pop__desc">{{ skill.description || '（无描述）' }}</span>
                            </span>
                            <span class="chat-skill-pop__tick" aria-hidden="true">
                                <svg v-if="isSkillSelected(skill.name)"
                                     viewBox="0 0 24 24" width="10" height="10"
                                     fill="none" stroke="currentColor" stroke-width="3.4"
                                     stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M20 6 9 17l-5-5"/>
                                </svg>
                            </span>
                            <button type="button" class="chat-skill-pop__star"
                                    :class="{ 'is-on': skill.favorite }"
                                    :title="skill.favorite ? '取消收藏' : '收藏这个技能'"
                                    :aria-label="skill.favorite ? '取消收藏' : '收藏这个技能'"
                                    @click.stop="toggleFavorite(skill.name)">
                                <svg viewBox="0 0 24 24" width="12" height="12"
                                     :fill="skill.favorite ? 'currentColor' : 'none'"
                                     stroke="currentColor" stroke-width="1.8"
                                     stroke-linecap="round" stroke-linejoin="round">
                                    <path d="m12 3 2.6 5.6 6.1.8-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.4l6.1-.8z"/>
                                </svg>
                            </button>
                            <!-- 「改成中文名」：目录名是路径（英文），改的是
                                 界面上显示的名字。点了就地变成输入框。 -->
                            <button type="button" class="chat-skill-pop__rename"
                                    v-if="renamingSkill !== skill.name"
                                    title="改成中文名"
                                    aria-label="把这个技能改成中文名"
                                    @click.stop="startRename(skill.name)">
                                <svg viewBox="0 0 24 24" width="12" height="12"
                                     fill="none" stroke="currentColor" stroke-width="1.8"
                                     stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                                    <path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>
                                </svg>
                            </button>
                        </div>
                        <div class="chat-skill-pop__empty" v-if="!listedSkills.length">
                            <template v-if="skillQuery">没有匹配的技能</template>
                            <template v-else-if="skillTab === 'favorite'">
                                还没有收藏的技能。点右边的星标可以收藏。
                            </template>
                            <template v-else-if="skillTab === 'all'">
                                还没有技能。点「创建」做一个。
                            </template>
                            <template v-else>
                                还没有技能。点「创建」做一个。
                            </template>
                        </div>
                    </div>
                </div>
                </Teleport>

                <input type="file" ref="fileInput" accept="image/*" multiple hidden @change="onFileChange" />

                <ImagePicker :open="pickerOpen"
                             :picked="references"
                             :folder-id="folderId"
                             @close="closePicker"
                             @pick="onPickImage" />
            </div>
        `,
    };

    // ---- 历史会话下拉菜单 ----
    //
    // 这以前是一块「抽屉」：它作为 `.chat-app` 的 flex 子项插在消息列表
    // 上方，一打开就把消息列表往下顶。现在它是一个**下拉菜单** ——
    // 绝对定位在右上角那个按钮下面，浮在消息列表之上，不改变布局。
    const HistoryDrawer = {
        props: {
            sessions: { type: Array, default: () => [] },
            activeId: { type: String, default: '' },
            open: { type: Boolean, default: false },
        },
        emits: ['open', 'new', 'select', 'rename', 'delete', 'close'],
        setup(props, { emit }) {
            const rootEl = ref(null);

            // 正在等确认删除的会话 id。
            //
            // 以前删除会弹一个对话框（``MagpiePrompt.confirm``），但那个
            // 对话框盖住了整个菜单 —— 用户看不清自己要删的是哪一个，
            // 而且弹窗一关，菜单也一起没了。现在改成**就地确认**：点
            // 一下删除按钮，那个位置就变成「✓ 确认 / ✕ 取消」两个小
            // 按钮，别的行一点不动。
            const confirmingId = ref('');

            // 菜单收起时清掉待确认状态 —— 否则下次打开菜单，上次那个
            // 会话还杵在「待确认」上，看起来像卡住了。
            watch(() => props.open, (isOpen) => {
                if (!isOpen) confirmingId.value = '';
            });

            function startDelete(session) {
                if (!session) return;
                confirmingId.value = session.id;
            }

            function cancelDelete() {
                confirmingId.value = '';
            }

            /** 确认删除 —— 这一步才真正通知父组件去删。 */
            function confirmDelete(session) {
                confirmingId.value = '';
                emit('delete', session);
            }

            // 点菜单外面就收起。菜单在按钮的定位上下文里，事件仍然挂在
            // document 上 —— 但要排除按钮本身（否则点按钮会先被这里收
            // 起，再被按钮的点击重新打开，闪一下）。
            function onDocumentPointerDown(event) {
                if (!props.open) return;
                const el = rootEl.value;
                if (el && el.contains(event.target)) return;
                if (event.target && event.target.closest
                    && event.target.closest('.chat-history-anchor')) return;
                emit('close');
            }

            function onDocumentKeydown(event) {
                if (event.key !== 'Escape' || !props.open) return;
                // 先取消「待确认删除」，再关菜单 —— 否则用户想放弃删除，
                // 一按 Esc 菜单直接没了，还得重新点开再来一遍。
                if (confirmingId.value) {
                    confirmingId.value = '';
                    return;
                }
                emit('close');
            }

            onMounted(() => {
                document.addEventListener('pointerdown', onDocumentPointerDown, true);
                document.addEventListener('keydown', onDocumentKeydown, true);
            });

            onUnmounted(() => {
                document.removeEventListener('pointerdown', onDocumentPointerDown, true);
                document.removeEventListener('keydown', onDocumentKeydown, true);
            });

            return { rootEl, confirmingId, startDelete, cancelDelete, confirmDelete };
        },
        template: `
            <!-- v-show, NOT v-if: the outside-click and Escape listeners
                 are registered in setup(), and setup() only runs while the
                 component is MOUNTED. With v-if the component is unmounted
                 whenever the menu is closed, so the listeners would never
                 be attached and the menu could only be closed by clicking
                 the button again.

                 NOTE: no backticks in this comment -- the whole template
                 is a JS template literal, and a backtick here would end
                 the string early and break the file. -->
            <div class="chat-history-menu" v-show="open" ref="rootEl">
                <div class="chat-history-head">
                    <span>历史对话</span>
                    <!-- The new-session button is an ICON (a pencil), not a
                         text pill: the header is a narrow strip and the
                         text pill pushed the title around. -->
                    <button class="chat-history-newbtn" title="新建对话"
                            aria-label="新建对话" @click="$emit('new')">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                             stroke-width="1.9" stroke-linecap="round"
                             stroke-linejoin="round" aria-hidden="true">
                            <path d="M12 20h9"/>
                            <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>
                        </svg>
                    </button>
                </div>
                <div class="chat-history-list">
                    <div class="chat-history-empty" v-if="!sessions.length">还没有对话记录</div>
                    <div class="chat-history-row" v-for="session in sessions" :key="session.id"
                         :class="{ 'is-active': session.id === activeId }">
                        <div class="chat-history-main" @click="$emit('select', session.id)">
                            <div class="chat-history-title">{{ session.title || '新对话' }}</div>
                            <div class="chat-history-meta">{{ session.messageCount || 0 }} 条消息</div>
                        </div>
                        <!-- Delete is a two-step, IN-PLACE confirmation: the
                             first click swaps this button for a confirm /
                             cancel pair right where it was. No dialog --
                             a modal would cover the list the user is
                             pointing at. -->
                        <div v-if="confirmingId === session.id" class="chat-history-confirm">
                            <button class="chat-history-confirm__btn is-ok" title="确认删除"
                                    aria-label="确认删除"
                                    @click.stop="confirmDelete(session)">✓</button>
                            <button class="chat-history-confirm__btn" title="取消"
                                    aria-label="取消删除"
                                    @click.stop="cancelDelete()">✕</button>
                        </div>
                        <template v-else>
                            <button class="chat-history-action" title="重命名"
                                    aria-label="重命名"
                                    @click.stop="$emit('rename', session)">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                     stroke-width="1.9" stroke-linecap="round"
                                     stroke-linejoin="round" aria-hidden="true">
                                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                                    <path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>
                                </svg>
                            </button>
                            <button class="chat-history-delete" title="删除"
                                    aria-label="删除"
                                    @click.stop="startDelete(session)">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                     stroke-width="1.9" stroke-linecap="round"
                                     stroke-linejoin="round" aria-hidden="true">
                                    <path d="M3 6h18"/>
                                    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>
                                    <path d="M10 11v6"/><path d="M14 11v6"/>
                                </svg>
                            </button>
                        </template>
                    </div>
                </div>
            </div>
        `,
    };

    window.MagpieChatUI.Attachments = Attachments;
    window.MagpieChatUI.Composer = Composer;
    window.MagpieChatUI.HistoryDrawer = HistoryDrawer;
})();
