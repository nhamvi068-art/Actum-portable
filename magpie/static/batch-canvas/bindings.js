/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 事件绑定

把 DOM 上的事件接到动作上：卡片动作（**事件委托**）、
提示词面板、区域级绑定。

   这一段是**分段脚本** —— 它不是一个自足的模块，而是一段会被
   拼进同一个闭包执行的代码。拼接之后，顶层的 ``const`` /
   ``function`` 在所有分段之间**互相可见**（和拆分之前一样）。

   怎么加新的一段：在 ``magpie/static/batch-canvas/`` 下建一个
   ``.js`` 文件，照这个形状写，然后在 ``gallery.html`` 里加一个
   ``<script>`` —— 顺序按依赖排（底层在前）。
   ═══════════════════════════════════════════════════════════════════ */

// 分段登记表 —— 第一个加载的分段把它建出来。
window.MagpieBatchCanvasParts = window.MagpieBatchCanvasParts || [];

window.MagpieBatchCanvasParts.push(
    function (window) {

    /* ── 事件绑定 ─────────────────────────────── */
    /* ── 事件绑定 ──────────────────────────────────────────────── */

    /**
     * 把**每一张卡片**里的进度卡动作接上。
     *
     * 进度卡是图库那个组件（``progress-card.js``），动作也是它自带的
     * —— 但「重试」在画布里要做的事不一样：画布要**重新提交这张卡**
     * （卡片自己的 taskId / 状态才会跟着更新），而不是在队列里重试
     * 那个已经结束的任务。
     */
    function bindCardProgress(host) {
        const progressCard = window.MagpieProgressCard;
        if (!progressCard || typeof progressCard.bindActions !== 'function') return;

        host.querySelectorAll('[data-bc-progress]').forEach((node) => {
            const cardId = node.getAttribute('data-bc-progress');
            // 幂等守卫：keyed 复用留下的进度卡按钮已经挂过监听，
            // 重复 bindActions 会让「重试/取消」点一次触发两次。
            // 按**按钮**打标而不是按容器：paintProgressCards 重建
            // 内层进度卡后按钮是新的、没有标记，仍能重新绑上。
            const actionBtns = node.querySelectorAll
                ? Array.prototype.slice.call(
                    node.querySelectorAll('[data-cgc-action]')) : [];
            if (actionBtns.length
                && actionBtns.every((btn) => btn._bcBound)) return;
            progressCard.bindActions(node, {
                retry: function () {
                    generateCard(cardId);
                },
                cancel: function (taskId) {
                    const queue = window.MagpieTaskQueue;
                    if (queue && typeof queue.cancelTask === 'function') {
                        queue.cancelTask(taskId);
                    } else {
                        api('/api/tasks/' + encodeURIComponent(taskId) + '/cancel',
                            { method: 'POST' }).catch(function () {});
                    }
                    toast('已请求取消生成');
                },
            });
            // 标记已绑的动作按钮 —— 下一次渲染若是复用节点，
            // bindCardProgress 开头就跳过，不会重复挂监听。
            actionBtns.forEach((btn) => { btn._bcBound = true; });
        });
    }

    /**
     * 卡片里出好的图 —— 点一下打开图库那张大图灯箱。
     *
     * 走的是 ``window.openLightbox``（图库网格点图片用的同一个函数）——
     * 所以评分、备注、标签、文件夹那一整套侧边栏都在，用户不用学
     * 第二套「怎么看大图」。
     *
     * 只认**出图后的缩略图**（``data-preview-image``）——
     * 生成中的进度卡、失败块都不受影响。
     */
    function bindCardPreview(host) {
        host.querySelectorAll('[data-preview-image]').forEach((img) => {
            if (img._bcPreviewBound) return;
            img._bcPreviewBound = true;
            img.addEventListener('click', (event) => {
                // 图片 id **点击时现读**，不在绑定时捕获。
                //
                // 左右切换是**就地**换图的（只改这个属性的值和 src），
                // 节点还是同一个、监听器还是这一个。绑定时捕获的话，
                // 翻到第 3 张再点开，灯箱里却是第 1 张。
                const id = Number(img.getAttribute('data-preview-image'));
                if (!Number.isFinite(id) || !id) return;
                // 别让点击冒泡到卡片上 —— 卡片本身还有别的点击行为。
                event.stopPropagation();
                event.preventDefault();
                if (typeof window.openLightbox === 'function') {
                    window.openLightbox(id);
                    return;
                }
                // 图库那块还没加载完 —— 退一步，新标签页打开原图。
                window.open('/api/file/' + id, '_blank', 'noopener noreferrer');
            });
        });
    }

    /**
     * 卡片上的「历史」按钮 —— 点开看这张卡的**全部结果**。
     *
     * 菜单挂在 ``<body>`` 上（不在卡片里）—— 卡片区有
     * ``overflow: hidden``，挂在里面会被裁掉。菜单里缩略图的交互
     * 由 ``cardHistoryMenu`` 自己负责（它每次打开现画现挂）。
     */
    function bindCardHistory(host) {
        host.querySelectorAll('[data-card-history]').forEach((btn) => {
            // 只有一张结果的卡，按钮是置灰的（原生 ``disabled``）——
            // 它本来也不派发 click，这里直接跳过。
            if (btn.disabled) return;
            if (btn._bcBound) return;
            btn._bcBound = true;
            btn.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const card = findCard(btn.dataset.cardHistory);
                if (!card) return;
                cardHistoryMenu.toggle(card, btn);
            });
        });
    }

    /**
     * 把**每一张卡片**里的模型 / 参数触发器接到共享选择器上。
     *
     * 和顶部的 ``bindParams`` 是同一套（``generation-picker.js``）——
     * 只是上下文换成这张卡自己的。样式、交互、键盘导航全都一样。
     */
    function bindCardParams(host) {
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;

        host.querySelectorAll('[data-card-id]').forEach((node) => {
            const cardId = node.getAttribute('data-card-id');
            const card = findCard(cardId);
            if (!card) return;
            const ctx = cardPickerCtx(card);

            const modelBtn = node.querySelector('#bcCardModel_' + cardId);
            if (modelBtn && !modelBtn._bcBound) {
                modelBtn._bcBound = true;
                picker.bindTrigger(modelBtn, (btn) => {
                    const fresh = findCard(cardId);
                    picker.openModelMenu(btn, fresh ? cardPickerCtx(fresh) : ctx);
                });
            }
            const paramBtn = node.querySelector('#bcCardParam_' + cardId);
            if (paramBtn && !paramBtn._bcBound) {
                paramBtn._bcBound = true;
                picker.bindTrigger(paramBtn, (btn) => {
                    const fresh = findCard(cardId);
                    picker.openParamMenu(btn, fresh ? cardPickerCtx(fresh) : ctx);
                });
            }
        });
    }

    /**
     * 把参数条的三个触发器接到共享选择器上。
     *
     * 单独一个函数，因为参数条 sometimes 会**只重画它自己**
     * （改一个参数不该把整张画布连同卡片一起重画）。
     */
    function bindParams(host) {
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;

        const modelBtn = host.querySelector('#bcParamModel');
        if (modelBtn && !modelBtn._bcBound) {
            modelBtn._bcBound = true;
            picker.bindTrigger(modelBtn, (node) => {
                picker.openModelMenu(node, pickerCtx());
            });
        }
        const paramBtn = host.querySelector('#bcParamSize');
        if (paramBtn && !paramBtn._bcBound) {
            paramBtn._bcBound = true;
            picker.bindTrigger(paramBtn, (node) => {
                picker.openParamMenu(node, pickerCtx());
            });
        }
        const countBtn = host.querySelector('#bcParamCount');
        if (countBtn && !countBtn._bcBound) {
            countBtn._bcBound = true;
            picker.bindTrigger(countBtn, (node) => {
                picker.openCountMenu(node, pickerCtx());
            });
        }
    }

    /* ── 提示词面板的事件绑定 ─────────────────────────────── */
    /* ── 提示词面板的事件绑定 ──────────────────────────────────── */

    /**
     * 把提示词面板接到事件上。
     *
     * **三页签各管一份草稿** —— 靠 ``State.promptMode`` 区分：
     * global → ``globalPrompt``、fission → ``fissionDraft``、
     * skill → ``skillInput``（后者由 ``skill-runner.js`` 的
     * ``bindSkillBar`` 实时保存）。切走了再切回来，刚写的东西还在。
     *
     * **打字的时候不整块重画** —— 用户正在 textarea 里打字的时候
     * 重画，光标就没了。所以「还没套用」的标记和按钮的可用状态
     * 都**就地更新**。
     */
    /* ── 指令整套替换：文本进需求栏 + 四模块图进参考图池 ─────────
       「文本生成 → 我的指令」选中一条指令时**整套替换**（已确认的决策）：
       文案覆盖需求输入栏全文，图片按四模块覆盖整个参考图池，之后在池子
       里逐格替换即可。池子非空时先确认；替换可撤销（undoPool）。 */

    function instructionPoolEntries(record) {
        if (!record || typeof record === 'string') return [];
        const out = [];
        const push = (imageId, slotType) => {
            const id = Number(imageId);
            if (!(id > 0)) return;
            if (['fourView', 'person', 'mood', 'sellingPoint'].indexOf(slotType) < 0) return;
            out.push({ imageId: id, slotType: slotType });
        };
        if (Array.isArray(record.poolImages)) {
            record.poolImages.forEach((e) => { if (e) push(e.imageId, e.slotType); });
        }
        if (!out.length) {
            // 旧指令兼容：ref1 → 四视图、ref2 → 卖点图（生成图是结果，不入池）。
            push(record.ref1ImageId, 'fourView');
            push(record.ref2ImageId, 'sellingPoint');
        }
        return out;
    }

    function instructionPoolExists(imageId) {
        // 图库里查不到的图片跳过。网络层失败（离线替身等）不当作缺失，
        // 只有服务端明确回非 2xx 才算这张图不存在。
        if (typeof fetch !== 'function') return Promise.resolve(true);
        return fetch('/api/thumb/' + encodeURIComponent(imageId) + '?w=40')
            .then((res) => !!(res && res.ok))
            .catch(() => true);
    }

    function poolIsNonEmpty() {
        return !!(mainImageId() || (poolRefs() && poolRefs().length));
    }

    async function applyInstructionToCanvas(record, host) {
        const content = typeof record === 'string'
            ? record : String((record && record.content) || '');
        if (!content.trim() && !instructionPoolEntries(record).length) return false;

        if (poolIsNonEmpty()) {
            const dialog = window.MagpieDialog;
            let confirmed = true;
            if (dialog && typeof dialog.confirm === 'function') {
                confirmed = await dialog.confirm('将替换当前参考图池，继续？', {
                    body: '选中指令后，文本将覆盖需求输入栏，' +
                        '四模块图片将覆盖整个参考图池。替换可以撤销。',
                    okText: '替换参考图池',
                    cancelText: '取消',
                });
            }
            if (!confirmed) {
                toast('已取消替换参考图池');
                return false;
            }
        }

        // 快照当前池子 —— 整池替换后悔药，与池子删图同一套反馈。
        const previousMain = State.pool ? State.pool.mainImageId : null;
        const previousMainWidth = State.pool ? State.pool.mainImageWidth : null;
        const previousMainHeight = State.pool ? State.pool.mainImageHeight : null;
        const previousRefs = poolRefs().slice();
        const previousEmptySlots = State.poolEmptySlots
            ? JSON.parse(JSON.stringify(State.poolEmptySlots)) : null;

        const entries = instructionPoolEntries(record);
        const live = [];
        let skipped = 0;
        for (const entry of entries) {
            // eslint-disable-next-line no-await-in-loop
            const exists = await instructionPoolExists(entry.imageId);
            if (exists) live.push(entry);
            else skipped += 1;
        }

        resetPoolEmptySlots();
        if (!State.pool) State.pool = { mainImageId: null, refs: [] };
        State.pool.mainImageId = null;
        State.pool.mainImageWidth = null;
        State.pool.mainImageHeight = null;
        State.pool.refs = [];
        let fourViewDone = false;
        live.forEach((entry) => {
            if (entry.slotType === 'fourView') {
                if (fourViewDone) return;
                fourViewDone = true;
                State.pool.mainImageId = entry.imageId;
                return;
            }
            State.pool.refs.push(makePoolRef(entry.imageId, entry.slotType,
                poolSlotCategory(entry.slotType)));
        });
        State.pool.refs.forEach((ref, i) => {
            ref.code = 'REF_' + String(i + 1).padStart(2, '0');
            ref.selected = true;
        });

        rememberPoolUndo('已替换参考图池（指令）', () => {
            State.pool.mainImageId = previousMain;
            State.pool.mainImageWidth = previousMainWidth;
            State.pool.mainImageHeight = previousMainHeight;
            State.pool.refs = previousRefs;
            if (previousEmptySlots) State.poolEmptySlots = previousEmptySlots;
            else resetPoolEmptySlots();
            render();
            savePool();
        });

        // 文本：整段替换需求栏 —— 写 State、同步输入框并派发 input 事件
        // （skill-runner 的监听会顺带刷新生成按钮可用性），不用 insertAtCaret。
        State.skillInput = content;
        const target = host && host.querySelector
            ? host.querySelector('#bcSkillInput') : null;
        if (target) {
            target.value = content;
            try {
                target.dispatchEvent(new Event('input', { bubbles: true }));
            } catch (err) { /* 替身 DOM 没有 dispatchEvent 时文本已就地同步 */ }
        }
        const generateBtn = host && host.querySelector
            ? host.querySelector('#bcSkillGenerate') : null;
        if (generateBtn) {
            generateBtn.disabled = !!State.skillBusy || !content.trim();
        }

        savePool();
        render();

        const applied = live.length;
        toast('已应用指令：需求文本已替换，参考图池灌入 ' + applied + ' 张'
            + (skipped ? '（跳过 ' + skipped + ' 张缺失图片）' : ''));
        return true;
    }

    function bindPromptPanels(host) {
        const area = host.querySelector('#bcPromptTextarea');
        const applyBtn = host.querySelector('#bcApplyGlobalPrompt');
        const fissionBtn = host.querySelector('#bcFissure');
        const aiFissionBtn = host.querySelector('#bcAiFission');
        const aiCountInput = host.querySelector('#bcAiFissionCount');
        const modeSelect = host.querySelector('#bcGlobalPromptMode');
        const dirtyTag = host.querySelector('.bc-prompt-dirty');
        const doneTag = host.querySelector('.bc-prompt-done');
        const autoToggle = host.querySelector('#bcAutoSyncGlobal');
        const resetBtn = host.querySelector('#bcResetAllToGlobal');

        // 模式切换 ─────────────────────────────────────────
        host.querySelectorAll('[data-prompt-mode]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const next = btn.getAttribute('data-prompt-mode');
                if (!next || next === promptMode()) return;
                // 先把当前模式的内容**存回它自己那一份**，再切 ——
                // 不然切走了就丢了用户刚打的字。
                if (area) {
                    if (promptMode() === 'global') {
                        State.globalPrompt = area.value;
                    } else {
                        State.fissionDraft = area.value;
                    }
                }
                State.promptMode = next;
                // 换模式 → 整个面板重画（占位符、按钮、标签都变了）。
                render();
            });
        });

        // 输入框 ───────────────────────────────────────────
        if (area) {
            area.addEventListener('input', () => {
                if (promptMode() === 'global') {
                    State.globalPrompt = area.value;
                    // 两个标记**互斥** —— 一个说「还没套用」，一个说
                    // 「已套用」。都常驻在 DOM 里，就地改显隐。
                    //
                    // 「实时同步」开着的时候**不显示**「还没套用」——
                    // 它正在自动同步，没什么好提醒的。
                    const dirty = globalPromptDirty();
                    const auto = State.autoSyncGlobal !== false;
                    if (dirtyTag) {
                        dirtyTag.style.display = (dirty && !auto) ? '' : 'none';
                    }
                    if (doneTag) {
                        doneTag.style.display = (dirty || !appliedPrompt())
                            ? 'none' : '';
                    }
                    if (applyBtn) {
                        applyBtn.disabled = !State.globalPrompt.trim();
                    }
                    saveGlobalPrompt();
                } else if (promptMode() === 'fission') {
                    State.fissionDraft = area.value;
                    if (fissionBtn) {
                        fissionBtn.disabled = !State.fissionDraft.trim();
                    }
                }
            });
        }

        // 提示词库 ────────────────────────────────
        //
        // 「+ 提示词库」/「我的指令」按钮 —— 打开一个**下拉面板**，
        // 长相跟图库输入栏里的「我的提示词」弹层一样
        // （历史/收藏切换 + 搜索 + 词条）。
        // 全局页只列图片类提示词，文本生成页只列 instruction 类指令。
        //
        // 指令：选中后**整套替换** —— 文本覆盖需求输入栏、四模块图片
        // 覆盖整个参考图池（池子非空时先确认），面板随后关掉（apply 里先
        // 弹确认框、成功后收起）。图片类提示词仍插到光标处、面板不关。
        host.querySelectorAll('[data-open-instruction-library]').forEach((btn) => {
            btn.addEventListener('click', () => {
                openPromptLibrary(btn, (record) => {
                    return applyInstructionToCanvas(record, host)
                        .then((applied) => {
                            if (applied) closePromptLibrary();
                            return applied;
                        });
                }, { category: 'instruction', title: '指令库' });
            });
        });
        host.querySelectorAll('[data-open-prompt-library]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const target = promptMode() === 'skill'
                    ? host.querySelector('#bcSkillInput') : area;
                openPromptLibrary(btn, (picked) => {
                    const content = typeof picked === 'string'
                        ? picked : String((picked && picked.content) || '');
                    if (!target || !content) return;
                    insertAtCaret(target, content);
                });
            });
        });

        // 「实时同步」开关 ────────────────────────────────
        //
        // 开 = 顶部改一句，下面**跟随全局**的卡片自动跟上。
        // 关 = 退回旧行为：改完要点「应用到全部卡片」才生效。
        //
        // 开关本身是**界面状态**，不落库 —— 它描述的是「这一次会话里
        // 用户想要哪种手感」，不是画布数据。
        if (autoToggle) {
            autoToggle.checked = State.autoSyncGlobal !== false;
            autoToggle.addEventListener('change', () => {
                State.autoSyncGlobal = !!autoToggle.checked;
                // 打开实时同步时取消排队的自动保存，避免它与手动同步打架。
                if (State._globalPromptTimer) {
                    window.clearTimeout(State._globalPromptTimer);
                    State._globalPromptTimer = null;
                    State._globalPromptVersion =
                        (State._globalPromptVersion || 0) + 1;
                }
                if (State.autoSyncGlobal) {
                    // 刚打开开关 —— 立刻把当前这一版同步过去，
                    // 否则用户会以为「开了就该生效」却什么都没发生。
                    syncGlobalPromptToFollowingCards();
                } else {
                    render();
                }
            });
        }

        if (modeSelect) {
            modeSelect.value = globalPromptMode();
            modeSelect.addEventListener('change', () => {
                State.globalPromptMode = modeSelect.value === 'prepend'
                    ? 'prepend' : 'append';
            });
        }

        if (applyBtn) {
            applyBtn.addEventListener('click', applyGlobalPrompt);
        }

        if (fissionBtn) {
            fissionBtn.addEventListener('click', () => fissionCards(fissionBtn));
        }

        if (aiFissionBtn) {
            aiFissionBtn.addEventListener('click', () => aiFissionCards(aiFissionBtn));
        }

        // AI 裂变要裂几张 —— 一个小数字框。
        if (aiCountInput) {
            aiCountInput.value = String(aiFissionCount());
            aiCountInput.addEventListener('change', () => {
                // 注意 ``n || 6`` 会把 **0** 变成 6 —— 而 0 是个
                // 越界的输入（用户把框清空了），它该被**夹到 1**，
                // 不是弹回默认值。空字符串才是「没填」。
                const raw = String(aiCountInput.value).trim();
                const n = raw === '' ? 6 : Number(raw);
                State.aiFissionCount = Number.isFinite(n)
                    ? Math.max(1, Math.min(Math.round(n), 12))
                    : 6;
                aiCountInput.value = String(State.aiFissionCount);
            });
        }

        // 「强制重置全部跟随全局」—— 后悔药。
        if (resetBtn) {
            resetBtn.addEventListener('click', resetAllCardsToGlobal);
        }
    }

    /**
     * 把全局提示词存回服务端。
     *
     * **防抖** —— 用户打字是连续的，每敲一下就发一次请求没道理。
     *
     * 失败**不打断界面** —— 提示词已经在本地 State 里生效了（用户
     * 看到的就是他写的），只是没存住。这时候提示一句就够了。
     */
    function saveGlobalPrompt() {
        clearTimeout(State._globalPromptTimer);
        State._globalPromptTimer = setTimeout(() => {
            State._globalPromptTimer = null;
            if (!State.canvasId) {
                // 还没有画布 —— 先建一个，提示词才有地方放。
                ensureCanvas()
                    .then(() => saveGlobalPrompt())
                    .catch((err) => {
                        console.warn('[magpie] 全局提示词保存失败', err);
                    });
                return;
            }
            const canvasId = State.canvasId;
            if (State._globalPromptSaving) {
                // 上一版还在飞 —— 等它落地再发**当前**这一版，
                // 避免两个 PATCH 在服务端乱序、旧版本盖掉新版本。
                State._globalPromptTimer = setTimeout(() => {
                    State._globalPromptTimer = null;
                    saveGlobalPrompt();
                }, 500);
                return;
            }
            State._globalPromptSaving = true;
            const version = (State._globalPromptVersion || 0) + 1;
            State._globalPromptVersion = version;
            const auto = State.autoSyncGlobal !== false;
            api('/api/batch/canvases/' + encodeURIComponent(canvasId)
                + '/global-prompt', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    prompt: State.globalPrompt,
                    // 「实时同步」开着时，保存**顺带**把这一版同步给
                    // 还在跟随全局的卡片。
                    //
                    // 为什么由后端做：只有后端知道每张卡上「已经带了
                    // 哪一版全局提示词」—— 摘旧段、拼新段都得靠它。
                    // 「已独立微调」的卡会被后端跳过。
                    sync: auto,
                    mode: globalPromptMode(),
                }),
            }).then((data) => {
                State._globalPromptSaving = false;
                // 打字过程中会有多个版本并发落库 —— 只认最新的那一版，
                // 旧响应不得触发 loadCanvas 覆盖新的 State.globalPrompt。
                if (version !== State._globalPromptVersion
                    || String(State.canvasId || '') !== String(canvasId)) return;
                if (!auto) return;
                // 同步过之后卡片的内容变了 —— 把它们拉回来重画。
                const changed = (data && data.changed) || 0;
                if (changed) {
                    loadCanvas(canvasId);
                } else {
                    // 标记要更新（「已套用到全部卡片」该亮起来了）。
                    scheduleRender();
                }
            }).catch((err) => {
                State._globalPromptSaving = false;
                if (version !== State._globalPromptVersion
                    || String(State.canvasId || '') !== String(canvasId)) return;
                console.warn('[magpie] 全局提示词保存失败', err);
                toast('全局提示词没能存住', 'error');
            });
        }, 500);
    }

    /**
     * 把全局提示词**同步给还在跟随全局的卡片**。
     *
     * 「实时同步」开着的时候，用户在顶部改一句，下面没被单独改过
     * 的卡片立刻跟上 —— 这才是「全局」该有的样子。
     *
     * 「已独立微调」的卡**不动** —— 用户亲手改过的那句话不该被
     * 顶部的改动冲掉。
     */
    function syncGlobalPromptToFollowingCards() {
        if (!State.canvasId) return Promise.resolve(null);
        return api('/api/batch/canvases/' + encodeURIComponent(State.canvasId)
            + '/global-prompt/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                prompt: (State.globalPrompt || '').trim(),
                mode: globalPromptMode(),
                // 只动**没被单独改过**的卡 —— 后端按 ``detached``
                // 过滤，前端不用自己筛（省得两边筛得不一样）。
            }),
        }).then((data) => {
            const changed = (data && data.changed) || 0;
            if (changed) {
                toast('已同步到 ' + changed + ' 张跟随全局的卡片');
                return loadCanvas(State.canvasId);
            }
            scheduleRender();
            return data;
        }).catch((err) => {
            console.warn('[magpie] 全局提示词同步失败', err);
            toast(err.message || '同步失败', 'error');
        });
    }

    /**
     * 「强制重置全部跟随全局」—— 后悔药。
     *
     * 无论哪张卡之前是不是被单独微调过，都拉回跟随全局，并带上
     * **当前**那一版全局提示词。
     */
    function resetAllCardsToGlobal() {
        if (!State.canvasId) {
            toast('还没有画布', 'error');
            return;
        }
        api('/api/batch/canvases/' + encodeURIComponent(State.canvasId)
            + '/global-prompt/reset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: globalPromptMode() }),
        }).then((data) => {
            const changed = (data && data.changed) || 0;
            toast('已把 ' + changed + ' 张卡片拉回跟随全局');
            return loadCanvas(State.canvasId);
        }).catch((err) => {
            toast(err.message || '重置失败', 'error');
            scheduleRender();
        });
    }

    /**
     * 让**一张**卡重新跟随全局。
     *
     * 用户在卡片上单独改过提示词之后，它进入「已独立微调」的保护
     * 状态 —— 全局同步不再碰它。想让它回到统一的样子，点卡片头上的
     * 「恢复同步」。
     */
    function restoreCardToGlobal(cardId) {
        if (!cardId) return;
        api('/api/batch/cards/' + encodeURIComponent(cardId)
            + '/follow-global', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: globalPromptMode() }),
        }).then(() => {
            toast('这张卡已恢复跟随全局');
            return loadCanvas(State.canvasId);
        }).catch((err) => {
            toast(err.message || '恢复失败', 'error');
            scheduleRender();
        });
    }

    /**
     * 「应用到全部卡片」—— 把全局提示词套用到下面每一张卡片。
     *
     * 走的是**后端那条路**（``POST /global-prompt/apply``）——
     * 后端负责把每张卡上「已经带的那段」摘掉再拼新的，所以重复点
     * 不会叠加。前端算不出这个（它不知道每张卡带的是哪一版）。
     */
    function applyGlobalPrompt(button) {
        if (State.applyingGlobalPrompt) return;
        if (!State.canvasId) {
            toast('还没有画布', 'error');
            return;
        }
        const text = (State.globalPrompt || '').trim();
        if (!text) {
            toast('先写点提示词', 'error');
            return;
        }
        // 取消还在排队的自动同步保存，避免它随后又同步一次。
        if (State._globalPromptTimer) {
            window.clearTimeout(State._globalPromptTimer);
            State._globalPromptTimer = null;
        }
        State._globalPromptVersion = (State._globalPromptVersion || 0) + 1;
        State.applyingGlobalPrompt = true;
        const canvasId = State.canvasId;
        render();
        api('/api/batch/canvases/' + encodeURIComponent(canvasId)
            + '/global-prompt/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                prompt: text,
                mode: globalPromptMode(),
            }),
        }).then((data) => {
            const changed = (data && data.changed) || 0;
            toast('已套用到 ' + changed + ' 张卡片');
            return loadCanvas(canvasId);
        }).catch((err) => {
            toast(err.message || '套用失败', 'error');
            scheduleRender();
        }).then(() => {
            State.applyingGlobalPrompt = false;
            scheduleRender();
        });
    }

    /** 本地拆分和 AI 裂变共用。只有明确选择替换才进入第二次确认。 */
    async function chooseFissionMode() {
        const existing = (State.cards || []).length;
        if (!existing) return 'replace';
        const dialog = window.MagpieDialog;
        if (!dialog || typeof dialog.choose !== 'function') {
            toast('无法打开裂变确认框，请刷新后重试', 'error');
            return null;
        }
        const choice = await dialog.choose('如何添加裂变结果？', {
            body: '画布已有 ' + existing + ' 张卡片。追加会保留原卡片和生成记录，' +
                '把新卡片放到末尾。',
            okText: '追加',
            secondaryText: '替换',
            cancelText: '取消',
        });
        if (choice === 'ok') return 'append';
        if (choice !== 'secondary') return null;
        const replace = await dialog.confirm('确定替换现有 ' + existing + ' 张卡片？', {
            body: '替换会清除旧卡片与任务、结果的关联，图片仍保留在图库里。',
            okText: '替换现有卡片',
            cancelText: '取消',
            danger: true,
        });
        return replace ? 'replace' : null;
    }

    /** 将已有提示词拆成卡片，不调用模型。 */
    function fissionCards(button) {
        if (State.fissionBusy) return;
        if (!State.canvasId) {
            toast('还没有画布', 'error');
            return;
        }
        const text = (State.fissionDraft || '').trim();
        if (!text) {
            toast('先粘一段提示词', 'error');
            return;
        }
        State.fissionBusy = true;
        if (button) {
            button.disabled = true;
            button.textContent = '拆分中…';
        }
        return chooseFissionMode().then((mode) => {
            if (!mode) {
                State.fissionBusy = false;
                if (button) {
                    button.disabled = false;
                    button.textContent = '裂变成卡片';
                    button.focus();
                }
                return null;
            }
            return api('/api/batch/canvases/' + encodeURIComponent(State.canvasId)
                + '/cards/fissure', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompts: text, mode: mode }),
            });
        }).then((data) => {
            if (!data) return null;
            const count = (data && data.count) || 0;
            toast('已裂变成 ' + count + ' 张卡片');
            // 稿子用掉了 —— 清空，别留着让人以为还能再点一次。
            State.fissionDraft = '';
            return loadCanvas(State.canvasId);
        }).catch((err) => {
            if (err) toast(err.message || '裂变失败', 'error');
            scheduleRender();
        }).then(() => {
            State.fissionBusy = false;
            scheduleRender();
        });
    }

    /**
     * 「AI 裂变」—— 让模型看着图池**写出**提示词，并裂变成卡片。
     *
     * 跟「裂变成卡片」（纯本地拆分）是**两件事**：
     *
     *   * 裂变成卡片 = 把**已经写好**的提示词切成卡片，不调模型；
     *   * AI 裂变 = 调模型**写**出提示词。
     *
     * 基准主图和选中的参考图作为素材，输入框里的文字作为补充要求。
     */
    function aiFissionCards(button) {
        if (State.fissionBusy) return;
        // 没有图就没有「看着图写」的依据 —— 模型只能凭空编。
        const refs = selectedRefs();
        const main = mainImageId();
        if (!main && !refs.length) {
            toast('先给画布配一张基准主图或参考图', 'error');
            return;
        }
        State.fissionBusy = true;
        if (button) {
            button.disabled = true;
            button.textContent = '裂变中…';
        }
        // 画布可能**还没有** —— 用户刚打开画布就点了 AI 裂变。
        // 这时候得先建一个，不能甩一句「还没有画布」就完事。
        return chooseFissionMode().then((mode) => {
            if (!mode) {
                State.fissionBusy = false;
                if (button) {
                    button.disabled = false;
                    button.textContent = 'AI 裂变';
                    button.focus();
                }
                return null;
            }
            return ensureCanvas().then((canvasId) => ({ canvasId: canvasId, mode: mode }));
        }).then((picked) => {
            if (!picked) return null;
            const canvasId = picked.canvasId;
            return api('/api/batch/canvases/' + encodeURIComponent(canvasId)
                + '/plan', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mode: picked.mode,
                    requirement: (State.fissionDraft || '').trim(),
                    count: aiFissionCount(),
                    mainImageId: main,
                    // 参考图连**代号**一起传 —— 模型回的 refCode 靠它对回
                    // 图库 id，卡片才知道自己复刻的是哪一张。
                    refs: refs.map((ref) => ({
                        id: ref.id,
                        code: ref.code,
                        category: ref.category || poolSlotCategory(ref.slotType),
                        slotType: ref.slotType || 'ref',
                        label: ref.label,
                    })),
                    // 卡片拿去**生图**的模型 —— 跟写提示词的文本模型是两回事。
                    imageModel: currentModel(),
                }),
            });
        }).then((data) => {
            if (!data) return;
            const count = (data.cards && data.cards.length) || 0;
            toast('AI 裂变出 ' + count + ' 张卡片');
            return loadCanvas(State.canvasId);
        }).catch((err) => {
            if (err) toast(err.message || 'AI 裂变失败', 'error');
            scheduleRender();
        }).then(() => {
            State.fissionBusy = false;
            scheduleRender();
        });
    }

    /** 「AI 裂变」要裂出几张卡片（限制在 1～12）。 */
    function aiFissionCount() {
        const n = Number(State.aiFissionCount) || 6;
        return Math.max(1, Math.min(n, 12));
    }

    /* ── 区域级绑定 ─────────────────────────────── */
    /* ── 区域级绑定 ──────────────────────────────────────────── */

    /**
     * 绑定**所有**区域。
     *
     * 各区域的绑定函数是**独立**的 —— 区域级重画（``renderRegions``）
     * 只重挂那一个区域的监听器，不会把别的区域也重挂一遍。
     */
    function bind(host) {
        bindErrorBanner(host);
        bindToolbar(host);
        bindPromptRegion(host);
        bindRefPool(host);
        bindGenBar(host);
        bindCardsRegion(host);
        bindUndoRegion(host);
    }

    /** 错误横幅区域 —— 只有「重试」。 */
    function bindErrorBanner(host) {
        const retryBtn = host.querySelector('#bcRetry');
        if (retryBtn) {
            retryBtn.addEventListener('click', () => {
                State.error = '';
                render();
                open();
            });
        }
    }

    /** 新增一张空白卡 —— 工具栏按钮与空状态按钮共用。 */
    function addBlankCard() {
        return ensureCanvas().then(() => api(
            '/api/batch/canvases/' +
                encodeURIComponent(State.canvasId) + '/cards',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mainImageId: mainImageId(),
                    refImageId: selectedRefs().length
                        ? selectedRefs()[0].id : null,
                    prompt: '',
                    overrides: {},
                }),
            })).then(() => loadCanvas(State.canvasId))
            .catch((err) => {
                toast((err && err.message) || '新增卡片失败', 'error');
            });
    }

    /** 生成栏区域 —— 默认参数 + 新增卡片 + 生成未完成（参考图池下方同一行）。 */
    function bindGenBar(host) {
        bindParams(host);
        const addCardBtn = host.querySelector('#bcAddCard');
        if (addCardBtn && !addCardBtn._bcBound) {
            addCardBtn._bcBound = true;
            addCardBtn.addEventListener('click', addBlankCard);
        }
        const generateBtn = host.querySelector('#bcGenerateAll');
        if (generateBtn && !generateBtn._bcBound) {
            generateBtn._bcBound = true;
            generateBtn.addEventListener('click', generateAll);
        }
    }

    /** 工具栏区域 —— 新建画布 / 历史 / 抓取设置 / 列数。 */
    function bindToolbar(host) {
        const newCanvasBtn = host.querySelector('#bcNewCanvas');
        if (newCanvasBtn) {
            newCanvasBtn.addEventListener('click', () => {
                createNewCanvas().catch((err) => {
                    console.warn('[magpie] 新建画布失败', err);
                    toast('新建画布失败', 'error');
                });
            });
        }

        const historyBtn = host.querySelector('#bcHistoryCanvas');
        if (historyBtn) {
            window.MagpieGenerationPicker.bindTrigger(
                historyBtn, openHistoryMenu);
        }

        const uploadBtn = host.querySelector('#bcUploadRef');
        if (uploadBtn) {
            uploadBtn.addEventListener('click', () => {
                pickFiles((files) => uploadRefs(files, 'sellingPoint'), true);
            });
        }

        const pickMainBtn = host.querySelector('#bcPickMain');
        if (pickMainBtn) {
            pickMainBtn.addEventListener('click', () => openPicker('main'));
        }

        // 「从图库挑参考图」—— 往池子里**新增**一张。
        //
        // 跟每格的「从图库挑」（原地替换那一格）是两回事：
        // 这里加的是**新的**一格，编号往后排。
        const pickRefBtn = host.querySelector('#bcPickRef');
        if (pickRefBtn) {
            pickRefBtn.addEventListener('click', () => openPicker('ref-add', null, 'sellingPoint'));
        }

        // 「一键引用到图库助手」—— 主图 + 整池参考图一起钉过去。
        const citeAllBtn = host.querySelector('#bcCiteAll');
        if (citeAllBtn) {
            citeAllBtn.addEventListener('click', citeAllToChat);
        }

        // 第三方抓取服务设置（工具栏上的那个）。
        const settingsBtn = host.querySelector('#bcAmazonSettings');
        if (settingsBtn) {
            settingsBtn.addEventListener('click', openAmazonSettings);
        }

        // 列数切换（6 / 5 / 4 / 3 列）—— 按钮在 render.js 里画出来，
        // 状态在 State.gridCols；不绑这里的话点了就是完全没反应
        // （以前只有渲染、没有绑定，测试只断言了按钮存在）。
        host.querySelectorAll('[data-grid-cols]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const cols = Number(btn.dataset.gridCols);
                if (![3, 4, 5, 6].includes(cols)) return;
                State.gridCols = cols;
                host.querySelectorAll('[data-grid-cols]').forEach((other) => {
                    other.classList.toggle('is-active',
                        Number(other.dataset.gridCols) === cols);
                });
                // 只重画卡片区（换列数类名即可，不动工具栏/输入框焦点）。
                renderCardsOnly();
            });
        });
    }

    /** 提示词面板区域 —— 只管提示词面板本身（默认参数已迁到生成栏）。 */
    function bindPromptRegion(host) {
        bindPromptPanels(host);
        if (typeof bindSkillBar === 'function') bindSkillBar(host);
    }

    /** 参考图池区域 —— 固定槽位、上传/挑图、勾选、清空。 */
    function bindRefPool(host) {
        // 四视图槽 —— 从图库挑 / 上传替换。
        host.querySelectorAll('[data-pick-main]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                if (event) event.stopPropagation();
                openPicker('main');
            });
        });
        host.querySelectorAll('[data-upload-main]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                pickFiles((files) => uploadMain(files[0]), false);
            });
        });

        // 每一格已落图槽位的「本地」/「图库」原地替换入口。
        // 拦下事件，避免顺手切换这一格的选中态。
        host.querySelectorAll('[data-upload-ref]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const refId = Number(btn.dataset.uploadRef);
                uploadRefReplace(refId, null, btn.dataset.slotType);
            });
        });
        host.querySelectorAll('[data-pick-ref]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const refId = Number(btn.dataset.pickRef);
                openPicker('ref', refId, btn.dataset.slotType);
            });
        });

        // 缩略图预览 —— 悬停放大预览 + 点击打开共享灯箱。
        host.querySelectorAll('[data-preview-ref]').forEach((el) => {
            const previewId = el.dataset.previewRef;
            el.addEventListener('mouseenter', () => {
                cardHoverPreview.show(previewId, el);
            });
            el.addEventListener('mouseleave', () => {
                cardHoverPreview.hide();
            });
            el.addEventListener('click', (event) => {
                event.stopPropagation();
                cardHoverPreview.hide();
                const id = Number(previewId);
                if (typeof window.openLightbox === 'function') {
                    window.openLightbox(id);
                    return;
                }
                window.open('/api/file/' + id, '_blank', 'noopener noreferrer');
            });
        });
        host.querySelectorAll('[data-set-main]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const id = Number(btn.dataset.setMain);
                if (!Number.isFinite(id) || !id) return;
                const previous = State.pool.mainImageId;
                State.pool.mainImageId = id;
                rememberPoolUndo('已更换四视图', () => {
                    State.pool.mainImageId = previous;
                    render();
                    savePool();
                });
                render();
                savePool();
            });
        });

        // 空槽位的「+ 添加XX」/「本地」/「图库」/「删除空槽位」。
        host.querySelectorAll('[data-slot-add]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const type = btn.dataset.slotAdd;
                if (SLOT_EMPTY_GROUPS.indexOf(type) < 0) return;
                poolEmptySlotKeys(type).push(nextPoolSlotKey(type));
                render();
            });
        });
        host.querySelectorAll('[data-slot-upload]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const key = btn.dataset.slotUpload;
                const type = btn.dataset.slotType;
                pickFiles((files) => uploadRefAppend(files[0], type, key), false);
            });
        });
        host.querySelectorAll('[data-slot-pick]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const key = btn.dataset.slotPick;
                const type = btn.dataset.slotType;
                openPicker('ref-add', key, type, key);
            });
        });
        host.querySelectorAll('[data-slot-remove]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const key = btn.dataset.slotRemove;
                const type = btn.dataset.slotType;
                const keys = poolEmptySlotKeys(type);
                const idx = keys.indexOf(key);
                if (idx < 0) return;
                keys.splice(idx, 1);
                render();
            });
        });

        // 兼容行的「归入…」—— 把旧 ref 迁到目标槽位，并同步 category。
        // ``data-migrate-legacy`` 为 ref id 时单张迁移；为 "all" 时整行归入卖点图。
        host.querySelectorAll('[data-migrate-legacy]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const target = btn.dataset.migrateLegacy;
                const legacyRefs = target === 'all'
                    ? poolRefs().filter((ref) => ref.slotType === 'ref')
                    : poolRefs().filter((ref) => ref.slotType === 'ref'
                        && String(ref.id) === String(target));
                if (!legacyRefs.length) return;
                let slotType = 'sellingPoint';
                if (target !== 'all') {
                    const category = String(legacyRefs[0].category || '');
                    if (category === '人物') slotType = 'person';
                    else if (category === '调性图' || category === '调性') {
                        slotType = 'mood';
                    }
                }
                const snapshot = legacyRefs.map((ref) => ({
                    ref: ref, slotType: ref.slotType,
                    category: ref.category, selected: ref.selected,
                }));
                legacyRefs.forEach((ref) => {
                    ref.slotType = slotType;
                    ref.category = poolSlotCategory(slotType);
                    ref.selected = true;
                });
                rememberPoolUndo('已把旧参考图归入' + poolSlotCategory(slotType), () => {
                    snapshot.forEach((entry) => {
                        entry.ref.slotType = entry.slotType;
                        entry.ref.category = entry.category;
                        entry.ref.selected = entry.selected;
                    });
                    render();
                    savePool();
                });
                render();
                savePool();
            });
        });

        // 头部「⋯」菜单 —— 低频入口收在这里。
        const moreWrap = host.querySelector('[data-pool-more]');
        if (moreWrap && !moreWrap._bcBound) {
            moreWrap._bcBound = true;
            const toggle = moreWrap.querySelector('[data-pool-more-toggle]');
            if (toggle) {
                toggle.addEventListener('click', (event) => {
                    event.stopPropagation();
                    moreWrap.classList.toggle('is-open');
                });
            }
            if (!document._bcPoolMoreBound) {
                document._bcPoolMoreBound = true;
                document.addEventListener('click', (event) => {
                    const cur = document.querySelector('[data-pool-more]');
                    if (cur && !cur.contains(event.target)) {
                        cur.classList.remove('is-open');
                    }
                });
            }
        }

        host.querySelectorAll('[data-clear-main]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const previous = State.pool.mainImageId;
                State.pool.mainImageId = null;
                rememberPoolUndo('已取消四视图', () => {
                    State.pool.mainImageId = previous;
                    render();
                    savePool();
                });
                render();
                savePool();
            });
        });

        // 「全选参考图」—— 把被取消勾选的都勾回来。
        const selectAllBtn = host.querySelector('#bcSelectAll');
        if (selectAllBtn) {
            selectAllBtn.addEventListener('click', () => {
                poolRefs().forEach((ref) => { ref.selected = true; });
                render();
                savePool();
            });
        }

        // 「清空参考图」—— 把整池洗掉，四视图也一并撤掉。
        // 破坏性动作，要点两次确认。
        const clearBtn = host.querySelector('#bcClearPool');
        if (clearBtn) {
            let armed = false;
            let armTimer = null;
            clearBtn.addEventListener('click', () => {
                if (!armed) {
                    armed = true;
                    clearBtn.textContent = '确认清空？';
                    armTimer = setTimeout(() => {
                        armed = false;
                        clearBtn.textContent = '清空参考图';
                    }, 3000);
                    return;
                }
                clearTimeout(armTimer);
                armed = false;
                clearBtn.textContent = '清空参考图';
                const previousRefs = poolRefs().slice();
                const previousMain = State.pool.mainImageId;
                State.pool.mainImageId = null;
                State.pool.refs = [];
                resetPoolEmptySlots();
                rememberPoolUndo('已清空参考图池', () => {
                    State.pool.mainImageId = previousMain;
                    State.pool.refs = previousRefs;
                    render();
                    savePool();
                });
                render();
                savePool();
            });
        }

        // 点参考图 = 切换选中态（只勾选的部分参与生成）。
        // Enter / Space 走同一条路。
        host.querySelectorAll('[data-toggle-ref]').forEach((cell) => {
            const toggle = (event) => {
                // 点「✕」或按钮行是移除/换图，不是切换选中。
                if (event && event.target && event.target.dataset
                    && (event.target.dataset.delRef
                        || event.target.dataset.previewRef
                        || event.target.dataset.setMain
                        || event.target.dataset.uploadRef
                        || event.target.dataset.pickRef
                        || event.target.dataset.slotRemove)) return;
                if (event && event.target
                    && event.target.closest('.bc-slot-cell__actions')) return;
                const id = Number(cell.dataset.toggleRef);
                const ref = poolRefs().find((item) => item.id === id);
                if (!ref) return;
                const previous = ref.selected !== false;
                ref.selected = previous ? false : true;
                rememberPoolUndo(previous
                    ? '已取消选用参考图'
                    : '已选用参考图', () => {
                    const target = poolRefs().find((item) => item.id === id);
                    if (target) target.selected = previous;
                    render();
                    savePool();
                });
                render();
                savePool();
            };
            cell.addEventListener('click', toggle);
            cell.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ' ||
                    event.key === 'Spacebar') {
                    event.preventDefault();
                    toggle(event);
                }
            });
            // 拖动排序：只在同一槽位类型内重排。
            cell.addEventListener('dragstart', (event) => {
                const data = event && event.dataTransfer;
                if (data) {
                    data.setData('text/x-bc-ref', String(cell.dataset.refIndex));
                    data.setData('text/x-bc-ref-id', String(cell.dataset.refId));
                    data.setData('text/x-bc-slot-type',
                        cell.dataset.slotType || 'ref');
                    data.effectAllowed = 'move';
                }
                cell.classList.add('is-dragging');
            });
            cell.addEventListener('dragend', () => {
                cell.classList.remove('is-dragging');
            });
            cell.addEventListener('dragover', (event) => {
                const data = event && event.dataTransfer;
                if (!data || !data.types
                    || data.types.indexOf('text/x-bc-ref') < 0) return;
                if ((data.getData('text/x-bc-slot-type') || 'ref')
                    !== (cell.dataset.slotType || 'ref')) return;
                event.preventDefault();
                cell.classList.add('is-drop-target');
            });
            cell.addEventListener('dragleave', () => {
                cell.classList.remove('is-drop-target');
            });
            cell.addEventListener('drop', (event) => {
                const data = event && event.dataTransfer;
                cell.classList.remove('is-drop-target');
                if (!data) return;
                if ((data.getData('text/x-bc-slot-type') || 'ref')
                    !== (cell.dataset.slotType || 'ref')) return;
                const from = Number(data.getData('text/x-bc-ref'));
                if (!Number.isFinite(from)) return;
                event.preventDefault();
                event.stopPropagation();
                const type = cell.dataset.slotType || 'ref';
                const scoped = poolRefs().map((ref, idx) => ({ ref, idx }))
                    .filter((item) => (item.ref.slotType || 'ref') === type);
                const fromScoped = scoped[from];
                const toScoped = scoped.find(
                    (item) => Number(item.ref.id) === Number(cell.dataset.refId));
                if (fromScoped && toScoped) {
                    moveRef(fromScoped.idx, toScoped.idx);
                }
            });
        });

        // 整池拖入 / 粘贴 —— 把文件直接扔进池子，或 Ctrl+V。
        // 默认落到卖点图槽位（无显式目标槽位时）。
        const poolHost = host.querySelector('[data-bc-region="refpool"]') || host;
        if (!poolHost._bcDropBound) {
            poolHost._bcDropBound = true;
            poolHost.addEventListener('dragover', (event) => {
                const data = event && event.dataTransfer;
                if (!data || !data.types) return;
                if (data.types.indexOf('Files') < 0) return;
                event.preventDefault();
                poolHost.classList.add('is-drop-active');
            });
            poolHost.addEventListener('dragleave', (event) => {
                if (event && event.target !== poolHost) return;
                poolHost.classList.remove('is-drop-active');
            });
            poolHost.addEventListener('drop', (event) => {
                const data = event && event.dataTransfer;
                poolHost.classList.remove('is-drop-active');
                if (!data || !data.files || !data.files.length) return;
                event.preventDefault();
                const files = Array.prototype.slice.call(data.files)
                    .filter((file) => file && /^image\//.test(file.type || ''));
                if (files.length) uploadRefs(files, 'sellingPoint');
            });
        }
        if (!document._bcPasteBound &&
            typeof document.addEventListener === 'function') {
            document._bcPasteBound = true;
            document.addEventListener('paste', (event) => {
                const hostNow = document.getElementById('batchCanvas');
                if (event.defaultPrevented || !hostNow
                    || !hostNow.getClientRects().length) return;
                // 在输入框里粘贴文字时不要抢。
                const active = document.activeElement;
                if (active && (active.tagName === 'INPUT' ||
                    active.tagName === 'TEXTAREA' || active.isContentEditable)) {
                    return;
                }
                const items = event && event.clipboardData && event.clipboardData.files;
                if (!items || !items.length) return;
                const files = Array.prototype.slice.call(items)
                    .filter((file) => file && /^image\//.test(file.type || ''));
                if (!files.length) return;
                event.preventDefault();
                uploadRefs(files, 'sellingPoint');
            });
        }
    }

    /** 卡片提示词与卡片内选择器 —— 由 HEAD 的单体实现保留下来。 */
    function bindCardPromptAndInline(host) {
        // 卡片上的提示词 —— 点一下就地展开成多行。
        //
        // 提示词**只有这一处**。之前同一句话在卡上出现三遍
        // （左上角黑条 / 输入框 / 底栏），三处都可能过期。
        host.querySelectorAll('[data-prompt-card]').forEach((area) => {
            area.addEventListener('focus', () => {
                const card = findCard(area.dataset.promptCard);
                if (card && !card.expanded) {
                    card.expanded = true;
                    // 重画之后要把焦点**还给这个框** —— 用户正在
                    // 打字，光标一丢就白干了。
                    render();
                    const next = document.querySelector(
                        '[data-prompt-card="' + area.dataset.promptCard + '"]');
                    if (next && next.focus) {
                        next.focus();
                        if (next.setSelectionRange && next.value) {
                            const end = next.value.length;
                            next.setSelectionRange(end, end);
                        }
                    }
                }
            });
        });

        // 提示词改动 → 防抖保存
        //
        // 改了就**脱离**全局 —— 这张卡从此进入保护状态，顶部的
        // 全局同步不再动它。
        //
        // 为什么：用户在这张卡上亲手写的话，是他的心血。顶部的全局
        // 提示词下一轮改动就会把它冲掉 —— 那用户以后就不敢在卡片上
        // 改东西了。
        //
        // **不整块重画** —— 用户正在 textarea 里打字，重画就没了
        // 光标。状态胶囊**就地改**（见 ``markCardDetached``）。
        host.querySelectorAll('[data-prompt-card]').forEach((area) => {
            area.addEventListener('input', () => {
                const cardId = area.dataset.promptCard;
                const card = findCard(cardId);
                // 本地先记上 —— 状态胶囊要**立刻**变成「已独立微调」，
                // 不等网络回来。
                if (card && !card.detached) {
                    card.detached = true;
                    markCardDetached(cardId);
                }
                clearTimeout(area._timer);
                area._timer = setTimeout(() => {
                    api('/api/batch/cards/' + encodeURIComponent(cardId), {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            prompt: area.value,
                            detached: true,
                        }),
                    }).catch((err) => {
                        console.warn('[magpie] 卡片提示词保存失败', err);
                    });
                }, 500);
            });
        });

        // 「恢复同步」—— 把这张卡拉回跟随全局。
        host.querySelectorAll('[data-card-follow-global]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                restoreCardToGlobal(btn.dataset.cardFollowGlobal);
            });
        });

        // 卡片内的模型 / 参数选择器 —— 和顶部生成参数栏共用
        // ``generation-picker.js``，所以样式和交互完全一致。
        bindCardParams(host);
        // 卡片内的进度卡动作（重试这张卡）。
        bindCardProgress(host);
        // 出好的图 —— 点一下打开图库那张大图灯箱。
        bindCardPreview(host);    }

    /**
     * 拖动排序 —— 把第 from 张参考图挪到第 to 张的位置。
     * 池子的顺序就是编号（参考 #N），所以挪完要重画。可以撤销。
     */
    function moveRef(from, to) {
        const refs = poolRefs().slice();
        if (!Number.isFinite(from) || !Number.isFinite(to)) return;
        if (from < 0 || from >= refs.length || to < 0 || to >= refs.length) return;
        if (from === to) return;
        const previous = refs.slice();
        const moved = refs.splice(from, 1)[0];
        refs.splice(to, 0, moved);
        State.pool.refs = refs;
        rememberPoolUndo('已调整参考图顺序', () => {
            State.pool.refs = previous;
            render();
            savePool();
        });
        render();
        savePool();
    }

    /**
     * 图层合成工作台接进批量画布 —— 从卡片结果图进入图层编辑。
     *
     * 图库灯箱里那套 ``MagpieLayerPreview`` 的回调（导出 / 存回 /
     * 保存偏移）在这里复用同一套端点，保证画布和灯箱行为一致。
     */
    function bindCardLayerPreview(host) {
        const LayerPreview = window.MagpieLayerPreview;
        if (!LayerPreview || typeof LayerPreview.mount !== 'function') return;

        host.querySelectorAll('[data-card-layer-preview]').forEach((btn) => {
            btn.addEventListener('click', async (event) => {
                event.stopPropagation();
                const imageId = Number(btn.dataset.cardLayerPreview);
                if (!Number.isFinite(imageId) || !imageId) return;
                let r;
                try {
                    r = await fetch('/api/images/' + imageId + '/layers');
                } catch (err) {
                    console.warn('[magpie] 图层加载失败', err);
                    toast('图层加载失败', 'error');
                    return;
                }
                if (!r.ok) {
                    toast('图层加载失败', 'error');
                    return;
                }
                const data = await r.json().catch(() => ({}));
                const layers = (data && data.layers) || [];
                const bg = layers.find((l) => l && l.role === 'background')
                    || layers[0] || {};
                const stage = btn.closest('.bc-card')
                    || host.querySelector('.bc-cards');
                if (!stage) return;
                const mount = document.createElement('div');
                mount.className = 'bc-layer-stage';
                stage.appendChild(mount);
                const instance = LayerPreview.mount(mount, layers, {
                    drawer: false,
                    canvasWidth: bg.width || 0,
                    canvasHeight: bg.height || 0,
                    sourceImageId: bg.sourceImageId || imageId,
                    onExport: async () => {
                        const res = await fetch(
                            '/api/images/' + imageId + '/layers/compose',
                            { method: 'POST' });
                        if (!res.ok) {
                            const err = await res.json().catch(() => ({}));
                            throw new Error(err.detail || ('HTTP ' + res.status));
                        }
                        const blob = await res.blob();
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = 'layers-' + imageId + '.png';
                        document.body.appendChild(a);
                        a.click();
                        a.remove();
                        setTimeout(() => URL.revokeObjectURL(url), 4000);
                        toast('合成图已导出');
                    },
                    onSaveLibrary: async () => {
                        const res = await fetch(
                            '/api/images/' + imageId + '/layers/compose?save=1',
                            { method: 'POST' });
                        const payload = await res.json().catch(() => ({}));
                        if (!res.ok) {
                            throw new Error(payload.detail || ('HTTP ' + res.status));
                        }
                        toast('合成图已存回图库');
                        if (typeof window.refreshGallery === 'function') {
                            await window.refreshGallery();
                        }
                        if (payload && payload.imageId
                            && typeof window.openLightbox === 'function') {
                            window.openLightbox(payload.imageId);
                        }
                        return payload;
                    },
                    onSaveOffsets: async (offsets) => {
                        const res = await fetch(
                            '/api/images/' + imageId + '/layers/offsets', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ offsets: offsets }),
                            });
                        const payload = await res.json().catch(() => ({}));
                        if (!res.ok) {
                            throw new Error(payload.detail || ('HTTP ' + res.status));
                        }
                        return payload;
                    },
                });
                btn._bcLayerInstance = instance;
            });
        });
    }

    /** 卡片区域 —— 卡片自身、多选/筛选、拖拽。 */
    function bindCardsRegion(host) {
        bindCardActions(host);
        bindCardPromptAndInline(host);
        bindCardDrag(host);
        bindCardLayerPreview(host);
    }

    /** 撤销条区域 —— 「撤销」按钮 + 参考图池的删除按钮。 */
    function bindUndoRegion(host) {
        bindUndoBar(host);

        host.querySelectorAll('[data-del-ref]').forEach((btn) => {
            btn.addEventListener('click', (event) => {
                event.stopPropagation();
                const id = Number(btn.dataset.delRef);
                const index = poolRefs().findIndex((r) => r.id === id);
                if (index < 0) return;
                const removed = poolRefs()[index];
                State.pool.refs = poolRefs().filter((r) => r.id !== id);
                rememberPoolUndo('已移除 1 张参考图', () => {
                    // 放回原位，不然编号会整体前移一位。
                    State.pool.refs.splice(index, 0, removed);
                    render();
                    savePool();
                });
                render();
                savePool();
            });
        });

    }

    /**
     * 卡片**自身**的所有交互 —— 生成、换图、删图、编辑提示词、
     * 复制、排序、恢复同步。
     *
     * 为什么单独抽出来：``renderCardsOnly``（筛选/搜索时只重画
     * 列表）会把卡片网格整个换掉 —— 那些新生成的 DOM 节点上
     * **没有事件**了。绑定函数必须能单独再跑一遍。
     */
    function bindCardActions(host) {
        // 卡片动作分两类绑定：
        //
        //   1. **委托**（``bindCardActionsDelegated``）—— 容器上挂
        //      少数几个监听器，靠 ``e.target.closest('[data-xxx]')``
        //      分发。监听器数从 O(卡片数 × 20) 降到 **O(1)**。
        //   2. **逐节点**（下面那几个）—— 绑在**会被换掉的节点**上，
        //      所以**每次渲染都要重挂**。
        //
        // 之前这两类混在一个函数里，委托那部分加了「只挂一次」的
        // 提前返回 —— 结果逐节点绑定也被一起挡掉了：``render()``
        // 换掉 ``host.innerHTML`` 之后，节点上的监听器就没了，
        // **第二次渲染之后卡片的历史按钮、灯箱、参数选择器全失效**。
        //
        // 委托的根是 **host**，不是网格 —— 网格是 ``render()`` 换掉的
        // 产物，挂在它身上的监听器会跟着一起消失。host 是**外层容器**，
        // 一直是同一个元素。
        if (!host._bcDelegated) {
            host._bcDelegated = true;
            bindCardActionsDelegated(host);
        }

        // 卡片内的模型 / 参数选择器 —— 和顶部生成参数栏共用
        // ``generation-picker.js``，所以样式和交互完全一致。
        bindCardParams(host);
        // 卡片内的进度卡动作（重试这张卡）。
        bindCardProgress(host);
        // 出好的图 —— 点一下打开图库那张大图灯箱。
        bindCardPreview(host);
        // 「历史」按钮 —— 点开看这张卡的全部结果。
        bindCardHistory(host);
        // 配对浮层缩略图的**悬浮大图预览** —— 和输入栏那排参考图
        // 的悬浮预览是同一套体验。
        //
        // 缩略图**长在卡片里** —— 所以这个绑定跟着卡片走，
        // 卡片网格被换掉时也得重新挂上。
        bindCardHoverPreview(host);
    }
    /**
     * 卡片动作的**委托**监听器 —— 只挂一次。
     *
     * 这一整段是**容器级**的：监听器挂在 `host` 上，靠
     * `e.target.closest('[data-xxx]')` 分发到具体那张卡的按钮。
     *
     * 为什么必须和「逐节点绑定」分开：委托的监听器**只挂一次**
     * （挂多次会重复触发），而逐节点绑定**每次渲染都要重挂**
     * （节点被换掉了）。
     */
    function bindCardActionsDelegated(host) {
        const grid = host;

        // 鼠标勾选不把光标从正在编辑的提示词移走；键盘仍可 Tab 到勾选框。
        grid.addEventListener('mousedown', (event) => {
            if (event.button !== 0 || !event.target.closest('.bc-card-check')) return;
            const active = document.activeElement;
            if (active && grid.contains(active) && active.matches('textarea')) {
                event.preventDefault();
            }
        });

        // ── 空状态「+ 新增卡片」—— 与工具栏按钮共用同一条建卡路径。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('.bc-add-card-btn');
            if (!btn || !grid.contains(btn)) return;
            addBlankCard();
            });

        // ── 保存失败的重试 —— 提示词 / 参数共用，失败不静默。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-retry-save]');
            if (!btn || !grid.contains(btn)) return;
            event.stopPropagation();
            retryCardSave(btn.dataset.retrySave);
            });

        // ── 多结果预览切换（上一张 / 下一张）—— 选择记在
        // State.previewImageByCard，优先级高于自动取最新图。
        grid.addEventListener('click', (event) => {
            const prevBtn = event.target.closest('[data-card-preview-prev]');
            const nextBtn = event.target.closest('[data-card-preview-next]');
            const btn = prevBtn || nextBtn;
            if (!btn || !grid.contains(btn)) return;
            event.stopPropagation();
            cycleCardPreview(btn.dataset.cardPreviewPrev || btn.dataset.cardPreviewNext, prevBtn ? -1 : 1);
        });

        // ── 清除筛选（空结果态）—— 回到「全部」并清空搜索词。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-clear-filter]');
            if (!btn || !grid.contains(btn)) return;
            State.filter = 'all';
            State.search = '';
            State.sort = 'slot';
            if (State.searchTimer) {
                window.clearTimeout(State.searchTimer);
                State.searchTimer = null;
            }
            render();
        });

        // ── 拖拽手柄键盘排序 —— 聚焦手柄后方向键移动一张卡。
        // 与拖拽排序用同一条规则：筛选 / 搜索 / 非画布顺序下不排序。
        grid.addEventListener('keydown', (event) => {
            const grip = event.target.closest ? event.target.closest('[data-card-grip]') : null;
            if (!grip || !grid.contains(grip)) return;
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown'
                && event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            if (!dragReorderEnabled()) {
                toast('切换到「画布顺序」并清除筛选后再排序', 'warn');
                return;
            }
            event.preventDefault();
            moveCard(grip.dataset.cardGrip,
                (event.key === 'ArrowUp' || event.key === 'ArrowLeft') ? 'up' : 'down');
        });

        // ── 单卡生成
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-gen-card]');
            if (!btn || !grid.contains(btn)) return;
            generateCard(btn.dataset.genCard, btn);
            });

        // ── 卡片配对浮层上的缩略图 —— 点哪颗换哪张。
        //
        // 这些是**这张卡自己的**绑定，跟池子那份互不影响 ——
        // 换一张卡的参考图，不该把整池都搅动。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-card-pick-main]');
            if (!btn || !grid.contains(btn)) return;
            openCardRefPicker(btn.dataset.cardPickMain, CARD_MAIN_SLOT);
            });
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-card-pick-ref]');
            if (!btn || !grid.contains(btn)) return;
            // 槽位下标 —— 这一颗是第几张参考图。
            const slot = Number(btn.dataset.cardRefSlot);
            openCardRefPicker(btn.dataset.cardPickRef,
            Number.isFinite(slot) ? slot : 0);
            });

        // ── 末尾的「+」空槽 —— 往这张卡上**加**参考图。
        //
        // 只有一个入口：从参考图池里挑（可多选）。卡片的图只能
        // 来自池子，不再在这里上传或开图库。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-card-add-ref]');
            if (!btn || !grid.contains(btn)) return;
            openCardRefPicker(btn.dataset.cardAddRef, 'add');
            });

        // ── 配对浮层上的**删除按钮** —— 把这张卡上的主图 / 参考图摘掉。
        //
        // 按钮**嵌在缩略图里面**，所以点它会同时冒泡到外层的
        // 「换图」按钮上 —— 必须拦一下，否则用户想删图，结果弹出了
        // 图库选择器。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-card-del-main]');
            if (!btn || !grid.contains(btn)) return;
            event.preventDefault();
            event.stopPropagation();
            clearCardRef(btn.dataset.cardDelMain, CARD_MAIN_SLOT);
            });
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-card-del-ref]');
            if (!btn || !grid.contains(btn)) return;
            event.preventDefault();
            event.stopPropagation();
            const slot = Number(btn.dataset.cardRefSlot);
            clearCardRef(btn.dataset.cardDelRef,
            Number.isFinite(slot) ? slot : 0);
            });

        // ── 从参考图池**拖**图到卡片上 ──────────────────────────
        //
        // 池子是卡片的来源，所以除了点选，也支持把池子里的缩略图
        // 直接拖到卡片的主图槽 / 参考图槽 / 「+」新增区。
        grid.addEventListener('dragover', (event) => {
            const zone = event.target.closest(
                '[data-card-pick-main],[data-card-pick-ref],[data-card-add-ref]');
            if (!zone || !grid.contains(zone)) return;
            const data = event.dataTransfer;
            if (!data || !data.types ||
                data.types.indexOf('text/x-bc-ref-id') < 0) return;
            event.preventDefault();
            zone.classList.add('is-drop-target');
        });
        grid.addEventListener('dragleave', (event) => {
            const zone = event.target.closest(
                '[data-card-pick-main],[data-card-pick-ref],[data-card-add-ref]');
            if (zone) zone.classList.remove('is-drop-target');
        });
        grid.addEventListener('drop', (event) => {
            const zone = event.target.closest(
                '[data-card-pick-main],[data-card-pick-ref],[data-card-add-ref]');
            if (!zone || !grid.contains(zone)) return;
            const data = event.dataTransfer;
            if (!data) return;
            const raw = data.getData('text/x-bc-ref-id');
            const imageId = Number(raw);
            if (!Number.isFinite(imageId) || !imageId) return;
            event.preventDefault();
            event.stopPropagation();
            zone.classList.remove('is-drop-target');
            if (zone.dataset.cardPickMain) {
                setCardRef(zone.dataset.cardPickMain, CARD_MAIN_SLOT, imageId);
            } else if (zone.dataset.cardPickRef) {
                const slot = Number(zone.dataset.cardRefSlot);
                setCardRef(zone.dataset.cardPickRef,
                    Number.isFinite(slot) ? slot : 0, imageId);
            } else if (zone.dataset.cardAddRef) {
                addCardRefs(zone.dataset.cardAddRef, [imageId]);
            }
        });

        // ── 删除这张卡 —— 留一份快照，5 秒内能撤销。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-del-card]');
            if (!btn || !grid.contains(btn)) return;
            deleteCardWithUndo(btn.dataset.delCard);
            });

        // ── 复制卡片 —— 新卡插在原卡后面。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-dup-card]');
            if (!btn || !grid.contains(btn)) return;
            event.stopPropagation();
            duplicateCard(btn.dataset.dupCard);
            });

        // ── 顺序调整（上移 / 下移）—— 拖拽之外的备选入口。
        //
        // 为什么必须有它：HTML5 拖拽在触控设备上**根本不触发**。
        // 只给拖拽的话，平板用户永远排不了序。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-card-move]');
            if (!btn || !grid.contains(btn)) return;
            event.stopPropagation();
            moveCard(btn.dataset.cardMoveId, btn.dataset.cardMove);
            });

        // ── 卡片上的提示词 —— 点一下就地展开成多行。
        //
        // 提示词**只有这一处**。之前同一句话在卡上出现三遍
        // （左上角黑条 / 输入框 / 底栏），三处都可能过期。
        grid.addEventListener('focusin', (event) => {
            const area = event.target.closest('[data-prompt-card]');
            if (!area || !grid.contains(area)) return;
            const card = findCard(area.dataset.promptCard);
            if (card && !card.expanded) {
                card.expanded = true;
                // 就地展开：只改行数与 class，不重渲染 —— 焦点、光标、
                // 选区全部原样保留。同步更新签名，避免下一次 keyed 重画
                // 误以为 HTML 没变而把正在输入的 textarea 重建掉。
                area.setAttribute('rows', '4');
                area.classList.remove('bc-prompt--compact');
                area.classList.add('bc-prompt--expanded');
                const cardNode = area.closest('[data-card-id]');
                if (cardNode) {
                    cardNode.setAttribute('data-bc-sig', cardSignature(card));
                }
            }
        });

        // 提示词改动 → 防抖保存
        //
        // 改了就**脱离**全局 —— 这张卡从此进入保护状态，顶部的
        // 全局同步不再动它。
        //
        // 为什么：用户在这张卡上亲手写的话，是他的心血。顶部的全局
        // 提示词下一轮改动就会把它冲掉 —— 那用户以后就不敢在卡片上
        // 改东西了。
        //
        // **不整块重画** —— 用户正在 textarea 里打字，重画就没了
        // 光标。状态胶囊**就地改**（见 ``markCardDetached``）。
        grid.addEventListener('input', (event) => {
            const area = event.target.closest('[data-prompt-card]');
            if (!area || !grid.contains(area)) return;
            const cardId = area.dataset.promptCard;
            const card = findCard(cardId);
            // 本地先记上 —— 状态胶囊要**立刻**变成「已独立微调」，
            // 不等网络回来。
            if (card && !card.detached) {
                card.detached = true;
                markCardDetached(cardId);
                }
            clearTimeout(area._timer);
            if (card) {
                card.prompt = area.value;
                card._pendingSave = { type: 'prompt', prompt: area.value };
            }
            area._timer = setTimeout(() => {
                api('/api/batch/cards/' + encodeURIComponent(cardId), {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        prompt: area.value,
                        detached: true,
                        }),
                    }).then(() => {
                        const c = findCard(cardId);
                        if (c && c._pendingSave && c._pendingSave.type === 'prompt'
                            && c._pendingSave.prompt === area.value) {
                            c._pendingSave = null;
                            c._unsaved = false;
                        }
                    }).catch((err) => {
                        const c2 = findCard(cardId);
                        if (c2) {
                            c2._unsaved = true;
                            c2._pendingSave = { type: 'prompt', prompt: area.value };
                        }
                        toast((err && err.message) || '提示词没能存住（未保存）', 'error');
                        render();
                    });
                }, 500);
            });

        // ── 「恢复同步」—— 把这张卡拉回跟随全局。
        grid.addEventListener('click', (event) => {
            const btn = event.target.closest('[data-card-follow-global]');
            if (!btn || !grid.contains(btn)) return;
            event.stopPropagation();
            restoreCardToGlobal(btn.dataset.cardFollowGlobal);
            });

        }

    });
