/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 挑图与上传

从图库挑图、本地上传、卡片自己的参考图绑定，
以及配对缩略图的悬浮大图预览。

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

    /* ── 配对缩略图的悬浮大图预览 ─────────────────────────────── */
    /* ── 配对缩略图的悬浮大图预览 ──────────────────────────────── */

    /**
     * 卡片配对浮层（主图1 + 参考图2）的**悬浮大图预览**。
     *
     * 跟输入栏那排参考图的悬浮预览是**同一套体验** —— 用户不该
     * 因为东西长在画布里就得学第二种看大图的方式。
     *
     * 实现照抄输入栏的 ``refPreview``（``ai-input-bar.js``）：
     *
     *   * 预览节点**挂在 ``<body>`` 上**，用 ``position: fixed``
     *     定位 —— 画布卡片区有 ``overflow: hidden``，预览挂在卡片
     *     里面会被裁掉；
     *   * 只有一个节点，悬浮下一颗缩略图就把同一个节点**重新指过去**
     *     —— 不用每次创建/销毁；
     *   * 记住的是**图库 id**，每次显示时**重新推导**图片地址 ——
     *     卡片重绘之后旧 id 可能已经失效，重新推导就不会留下
     *     一张「已经不存在的图」。
     */
    /** 三处悬浮预览共用的浮层节点获取逻辑（挂 body、单例复用）。 */
    function bcHoverLayer(className, current) {
        if (current && current.isConnected) return current;
        const div = document.createElement('div');
        div.className = className;
        div.setAttribute('aria-hidden', 'true');
        document.body.appendChild(div);
        return div;
    }

    /** 打开中的批量弹窗栈 —— Esc 只关最顶层，不一次全关。 */
    const bcModalStack = [];

    /** 批量画布弹窗共用脚手架：Esc / 点背景关闭、Tab 焦点圈定、
     * 关闭后把焦点还给打开前的元素。三个弹窗（图库挑图、
     * 卡片参考图、抓取服务设置）共用，手感一致。
     */
    function mountBcModal(backdrop, focusEl) {
        const prevFocus = document.activeElement || null;
        const entry = { backdrop: backdrop, closed: false };
        bcModalStack.push(entry);
        function onKey(event) {
            if (entry.closed
                || bcModalStack[bcModalStack.length - 1] !== entry) return;
            if (event.key === 'Escape') { event.preventDefault(); close(); return; }
            if (event.key !== 'Tab') return;
            const items = Array.prototype.slice.call(backdrop.querySelectorAll(
                'button, input, select, textarea, [tabindex]')).filter((el) =>
                !el.disabled && el.offsetParent !== null);
            if (!items.length) return;
            const first = items[0];
            const last = items[items.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
        function close() {
            if (entry.closed) return;
            entry.closed = true;
            const at = bcModalStack.indexOf(entry);
            if (at >= 0) bcModalStack.splice(at, 1);
            if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
            document.removeEventListener('keydown', onKey);
            if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
                try { prevFocus.focus(); } catch (err) {}
            }
        }
        document.addEventListener('keydown', onKey);
        backdrop.addEventListener('mousedown', (event) => {
            if (event.target === backdrop) close();
        });
        if (focusEl && typeof focusEl.focus === 'function') focusEl.focus();
        return close;
    }

    const cardHoverPreview = {
        node: null,
        imageId: null,
        anchor: null,
        scrollBound: false,

        ensure() {
            this.node = bcHoverLayer('bc-card-pair__hover', this.node);
            if (!this.scrollBound) {
                this.scrollBound = true;
                // 滚轮滚动不会触发 mouseleave，预览会留在旧坐标上。
                window.addEventListener('scroll', () => this.hide(), true);
                window.addEventListener('resize', () => this.hide());
            }
            return this.node;
        },

        show(imageId, anchor) {
            if (!imageId) return;
            this.imageId = imageId;
            this.anchor = anchor;
            this.sync();
        },

        /** 重新推导预览内容 —— 卡片重绘后旧图可能已经没了。 */
        sync() {
            if (!this.imageId || !this.anchor || !this.anchor.isConnected) {
                this.hide();
                return;
            }
            const node = this.ensure();
            const src = '/api/file/' + encodeURIComponent(this.imageId);
            if (node.dataset.bcSrc !== src) {
                node.innerHTML = '<img src="' + esc(src) + '" alt="">';
                node.dataset.bcSrc = src;
            }
            node.classList.add('bc-card-pair__hover--visible');

            const rect = this.anchor.getBoundingClientRect();
            node.style.left = (rect.left + rect.width / 2) + 'px';
            node.style.top = (rect.top - 8) + 'px';
        },

        hide() {
            this.imageId = null;
            this.anchor = null;
            if (!this.node) return;
            this.node.classList.remove('bc-card-pair__hover--visible');
        },
    };

    /**
     * 给每张卡片的配对缩略图接上悬浮预览。
     *
     * 绑在**缩略图按钮**上（不是删除按钮上）—— 删除按钮自己会
     * 拦掉冒泡，所以悬浮它不会误触发预览。
     */
    function bindCardHoverPreview(host) {
        host.querySelectorAll('[data-bc-hover]').forEach((btn) => {
            const imageId = btn.dataset.bcHover;
            if (!imageId || btn._bcHoverBound) return;
            btn._bcHoverBound = true;
            btn.addEventListener('mouseenter', () => {
                cardHoverPreview.show(imageId, btn);
            });
            btn.addEventListener('mouseleave', () => {
                cardHoverPreview.hide();
            });
        });
        // 卡片刚被重绘 —— 之前指着的那颗可能已经没了，
        // 重新推导，别把一张过期的图留在屏幕上。
        cardHoverPreview.sync();
    }

    /* ── 手动上传 / 挑图 ─────────────────────────────── */
    /* ── 手动上传 / 挑图 ───────────────────────────────────────── */

    /**
     * 弹一个系统文件选择框。
     *
     * ``multiple`` 决定能不能一次选多张 —— 主图和「整池批量上传」
     * 都是单张，参考图替换也是单张。
     */
    function pickFiles(onFiles, multiple) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.multiple = !!multiple;
        input.addEventListener('change', () => {
            const files = Array.prototype.slice.call(input.files || []);
            if (!files.length) return;
            onFiles(files);
        });
        input.click();
    }

    /**
     * 把本地文件传进图库，拿到图库 id。
     *
     * 走 ``/api/upload-references``（同步导入，直接拿到图库 id），
     * 和输入栏的「上传参考图」是同一条链路。
     */
    function uploadFiles(files) {
        const form = new FormData();
        files.forEach((file) => form.append('files', file, file.name));
        return fetch('/api/upload-references', { method: 'POST', body: form })
            .then((res) => res.json().catch(() => null))
            .then((data) => {
                const images = (data && data.images) || [];
                if (!images.length) {
                    toast('上传失败', 'error');
                    return null;
                }
                if (typeof window.refreshGallery === 'function') {
                    window.refreshGallery();
                }
                return images;
            })
            .catch(() => {
                toast('上传失败', 'error');
                return null;
            });
    }

    /** 上传回调里判断：发起上传时那张画布还是不是当前画布。 */
    function uploadCanvasMatches(canvasId) {
        return !!canvasId
            && String(State.canvasId || '') === String(canvasId);
    }

    /**
     * 整池上传 —— 「上传参考图」按钮。
     *
     * 传进来的图进参考图池 —— 从这里看它们是「版式参考」，
     * 不是基准主图（基准主图要用户明确选）。池子空着的时候，
     * 第一张顺手当上基准主图，省得用户再挑一遍。
     */
    function uploadRefs(files, slotType) {
        const canvasId = State.canvasId;
        const type = SLOT_TYPES.indexOf(slotType) >= 0 ? slotType : 'ref';
        State.uploading = true;
        render();
        uploadFiles(files)
            .then((images) => {
                if (!images || !uploadCanvasMatches(canvasId)) return;
                const existing = poolRefs();
                const main = mainImageId();
                let nextCode = existing.length;
                images.forEach((image) => {
                    nextCode += 1;
                    // 只有默认「整池上传」且池子完全空时，第一张顺手
                    // 当上四视图；按指定槽位上传时严格落在目标槽位。
                    if (type === 'ref' && !main
                        && !State.pool.refs.length) {
                        State.pool.mainImageId = image.id;
                        State.pool.mainImageWidth = image.width || null;
                        State.pool.mainImageHeight = image.height || null;
                        return;
                    }
                    const ref = makePoolRef(image.id, type, image.filename || '',
                        image.width, image.height);
                    ref.code = 'REF_' + String(nextCode).padStart(2, '0');
                    State.pool.refs.push(ref);
                });
                toast('已上传 ' + images.length + ' 张参考图');
                savePool();
            })
            .finally(() => {
                State.uploading = false;
                scheduleRender();
            });
    }

    /**
     * 上传一张图当**基准主图**。
     *
     * 有主图就换掉，没有就直接设上 —— 两种情况对用户来说是同一个
     * 动作（「把手上这张图设成基准主图」），不该分两个入口。
     */
    function uploadMain(file) {
        const canvasId = State.canvasId;
        State.uploading = true;
        render();
        uploadFiles([file])
            .then((images) => {
                if (!images || !images.length
                    || !uploadCanvasMatches(canvasId)) return;
                State.pool.mainImageId = images[0].id;
                State.pool.mainImageWidth = images[0].width || null;
                State.pool.mainImageHeight = images[0].height || null;
                toast('基准主图已更新');
                savePool();
            })
            .finally(() => {
                State.uploading = false;
                scheduleRender();
            });
    }

    /**
     * 上传一张图**追加到池子末尾**。
     *
     * 池子里的「+」走这条 —— 新增一张，不动已有的。
     */
    function uploadRefAppend(file, slotType, emptyKey) {
        const canvasId = State.canvasId;
        const type = SLOT_TYPES.indexOf(slotType) >= 0 ? slotType : 'ref';
        State.uploading = true;
        render();
        uploadFiles([file])
            .then((images) => {
                if (!images || !images.length
                    || !uploadCanvasMatches(canvasId)) return;
                // 填的是空槽时，把对应空槽移除，避免重复出现一格。
                if (emptyKey) {
                    const keys = poolEmptySlotKeys(type);
                    const idx = keys.indexOf(emptyKey);
                    if (idx >= 0) keys.splice(idx, 1);
                }
                State.pool.refs.push(makePoolRef(
                    images[0].id, type, images[0].filename || '',
                    images[0].width, images[0].height));
                toast('已新增 1 张' + poolSlotName(type));
                savePool();
            })
            .finally(() => {
                State.uploading = false;
                scheduleRender();
            });
    }

    /**
     * 把某一格参考图**原地换成**另一张图。
     *
     * 「上传」和「从图库挑」两个入口最后都汇到这儿 —— 所以两条路
     * 的行为**必然一致**（编号不变、选中态不变、主图联动）。
     *
     * ``newId`` 是新的图库 id，``label`` 是显示用的名字。
     */
    function replaceRef(newId, refId, label, slotType, width, height) {
        const target = poolRefs().find((ref) => Number(ref.id) === Number(refId));
        if (!target) return;
        // 这一格**同时也是基准主图**的话（主图是从池子里选的那张），
        // 换图之后主图也得跟着换 —— 否则画布上「图1」和「图2」
        // 指的是同一张旧图，新图反而不算主图了。
        const wasMain = Number(mainImageId()) === Number(refId);
        // 注意：``target`` 是 ``State.pool.refs`` 里的**原对象**
        // —— 原地改字段，别换成新对象（那样 ``render`` 之后
        // 引用就丢了）。
        const type = SLOT_TYPES.indexOf(slotType) >= 0
            ? slotType : (target.slotType || 'ref');
        target.id = newId;
        target.label = label || target.label;
        target.code = target.code || ('REF_' + String(
            poolRefs().length).padStart(2, '0'));
        target.category = poolSlotCategory(type);
        target.slotType = type;
        target.selected = target.selected !== false;
        const rw = Number(width);
        const rh = Number(height);
        target.width = rw > 0 ? rw : null;
        target.height = rh > 0 ? rh : null;
        if (wasMain) {
            State.pool.mainImageId = newId;
            State.pool.mainImageWidth = target.width;
            State.pool.mainImageHeight = target.height;
        }
    }

    /**
     * 上传一张图**替换掉某一格参考图**。
     *
     * 原地替换 —— 这一格的**编号（图N）不变**，所以提示词里的
     * ``[图N]`` 不用改，选中态也照旧。
     */
    function uploadRefReplace(refId, file, slotType) {
        const canvasId = State.canvasId;
        const target = poolRefs().find((ref) => Number(ref.id) === Number(refId));
        if (!target) return;
        if (file) return uploadRefReplaceWithFile(refId, file, slotType);
        pickFiles((files) => uploadRefReplaceWithFile(refId, files[0], slotType), false);
    }

    function uploadRefReplaceWithFile(refId, file, slotType) {
        const canvasId = State.canvasId;
        State.uploading = true;
        render();
        uploadFiles([file])
            .then((images) => {
                if (!images || !images.length
                    || !uploadCanvasMatches(canvasId)) return;
                replaceRef(images[0].id, refId, images[0].filename || '', slotType,
                    images[0].width, images[0].height);
                toast('参考图已替换');
                savePool();
            })
            .finally(() => {
                State.uploading = false;
                scheduleRender();
            });
    }

    /**
     * 「一键引用到图库助手」—— 把**基准主图 + 整池参考图**一起钉到
     * 图库助手的输入框。
     *
     * 这是「画布 → 助手」那半条链路：用户在画布上攒好了参考图，
     * 但提示词得由助手写（助手才能照着技能、照着对话历史产出）。
     * 一键引用把图钉过去，用户直接在助手里描述需求或者选技能，
     * 助手看到图 + 文字，产出提示词。
     *
     * 走 ``window.MagpieChatBridge.setReference`` —— 它是**累加**的
     * （而且会去重），所以主图和参考图会依次钉上，不会互相顶掉。
     *
     * 主图带 ``position: 0`` —— 钉到**第一位**。提示词里的「[图1]」
     * 指的是主图，而发给模型的图片是按引用顺序排的；主图排在末尾，
     * 「[图1]」就对不上号了。
     *
     * 引用要的是**图库 id** —— 图必须已经入库。这一步的前提是
     * 「提取 → 确认入库」那一步做完了。
     */
    function citeAllToChat() {
        const bridge = window.MagpieChatBridge;
        if (!bridge || typeof bridge.setReference !== 'function') {
            toast('图库助手尚未就绪', 'error');
            return;
        }

        // 主图排第一 —— 助手里看到的顺序跟画布上一致。
        //
        // 关键：**主图不一定在 ``pool.refs`` 里**。用户从图库挑一张
        // 当主图时，只设了 ``pool.mainImageId``，并没有往 refs 里加
        // 条目（主图占着「图1」，不跟参考图抢编号）。所以这里**不能**
        // 只在 refs 里找主图 —— 找不到就等于主图根本没被引用过去。
        //
        // 正确做法：主图直接按 ``mainImageId`` 造一个条目，refs 里
        // 碰巧也有它就跳过（不重复引用）。
        const assets = [];
        const mainId = Number(mainImageId()) || 0;
        if (mainId) {
            const inPool = poolRefs().find((ref) => Number(ref.id) === mainId);
            assets.push(inPool || {
                id: mainId,
                label: '基准主图',
                code: '图1',
            });
        }
        selectedRefs().forEach((ref) => {
            if (Number(ref.id) === mainId) return;
            assets.push(ref);
        });

        if (!assets.length) {
            toast('参考图池是空的 —— 先挑几张图');
            return;
        }

        // 逐张钉 —— ``setReference`` 是累加的，去重也在它那边做。
        //
        // 主图要带 ``position: 0`` —— 钉到**第一位**。提示词里的
        // 「[图1]」指的是主图，而发给模型的图片是按引用顺序排的；
        // 主图排在末尾，「[图1]」就对不上号了。
        let failed = 0;
        assets.reduce((chain, asset, index) => chain.then(() => {
            const payload = {
                id: asset.id,
                title: asset.label || asset.filename || '',
                url: '/api/thumb/' + asset.id,
            };
            // 只有主图排第一；参考图按池子里的顺序追加。
            if (mainId && Number(asset.id) === mainId) payload.position = 0;
            return Promise.resolve(bridge.setReference(payload))
                .catch(() => { failed += 1; });
        }), Promise.resolve()).then(() => {
            if (failed) {
                toast('有 ' + failed + ' 张没能引用到助手');
            } else {
                toast('已引用 ' + assets.length + ' 张到图库助手'
                    + (mainId ? '（主图1 + ' + (assets.length - 1) + ' 张参考图）' : ''));
            }
            // 助手面板得打开 —— 引用的图钉在它的输入框上，看不见等于没引。
            if (typeof window.openChatPanel === 'function') {
                window.openChatPanel();
            }
        });
    }

    /**
     * 一张图在挑图弹层里的宽高比。
     *
     * ``/api/picker/images`` 已经把图片记录里的 ``width`` / ``height``
     * 一起带回来了 —— 瀑布流按这个比例排版，图才不会被裁成方块。
     *
     * 算不出来时（老数据、SVG 之类）退回 1:1 —— 宁可方一点，
     * 也别让整列塌成一条缝。
     */
    function pickerRatio(image) {
        const w = Number(image && image.width) || 0;
        const h = Number(image && image.height) || 0;
        if (!w || !h) return '1 / 1';
        return w + ' / ' + h;
    }

    /**
     * 给一个格子**盖上** ✓ 角标。
     *
     * 角标是绝对定位在格子右上角的 —— 格子本身要 ``position: relative``
     * 当参照（CSS 里已经给了）。
     */
    function addTick(cell) {
        if (!cell) return;
        if (cell.querySelector('.bc-picker-cell__tick')) return;
        const tick = document.createElement('span');
        tick.className = 'bc-picker-cell__tick';
        tick.setAttribute('aria-hidden', 'true');
        tick.textContent = '✓';
        cell.appendChild(tick);
    }

    /**
     * 把格子上的 ✓ 角标**摘掉**。
     */
    function removeTick(cell) {
        if (!cell) return;
        const tick = cell.querySelector('.bc-picker-cell__tick');
        if (tick && tick.parentNode) tick.parentNode.removeChild(tick);
    }

    /**
     * 挑图弹层里的一个格子。
     *
     * 比例写成**内联**的 ``aspect-ratio`` —— 网格本身不知道每张图
     * 多大，只有这一格知道。这样图片加载之前盒子就已经是最终高度，
     * 瀑布流不会「先塌下去再被撑开」，卡片不乱跳。
     *
     * ``on`` 是多选时的**选中态**（已经绑在这张卡上的图也要标出来，
     * 让用户一眼看出哪几张已经用过了）。
     */
    function pickerCellHtml(image, on) {
        return '<button class="bc-picker-cell' + (on ? ' is-on' : '') + '" ' +
            'data-pick-id="' +
            image.id + '" title="' +
            esc(image.filename || '') + '">' +
            '<img style="aspect-ratio: ' + pickerRatio(image) + '" src="' +
            esc(image.url || '') + '" alt="" loading="lazy" decoding="async">' +
            (on
                ? '<span class="bc-picker-cell__tick" aria-hidden="true">✓</span>'
                : '') +
        '</button>';
    }

    /**
     * 从图库挑一张图 —— 用现成的 ``/api/picker/images`` 接口。
     *
     * 自己不做上传/挑选 UI，只做一个轻量弹层：搜索 + 网格 + 点选。
     *
     * ``mode`` 有三种：
     *
     *   * ``"main"`` —— 挑一张当**基准主图**（换掉现在那张，单选）。
     *   * ``"ref"``  + ``refId`` —— 挑一张**替换那一格参考图**
     *     （编号不变，提示词里的 [图N] 不用改，单选）。
     *   * ``"ref-add"``（或任何其它值）—— **可多选新增**到池子末尾：
     *     点格子切换选中、底栏「确定」一次性批量入池。
     */
    function openPicker(mode, refId, slotType, emptyKey) {
        const type = SLOT_TYPES.indexOf(slotType) >= 0 ? slotType : 'ref';
        const isAdd = mode !== 'main' && mode !== 'ref';
        const picked = [];
        const pickedDims = {};
        const backdrop = document.createElement('div');
        backdrop.className = 'bc-picker-backdrop';
        backdrop.innerHTML =
            '<div class="bc-picker">' +
              '<div class="bc-picker-head">' +
                '<span class="bc-picker-title">' +
                  (isAdd ? '在当前项目库中挑选（可多选）' : '在当前项目库中挑选') +
                '</span>' +
                '<input class="bc-input" id="bcPickerSearch" type="text" ' +
                    'placeholder="搜索图库（文件名 / 标签）" />' +
                '<button class="bc-icon-btn" id="bcPickerClose" ' +
                    'title="关闭">✕</button>' +
              '</div>' +
              '<div class="bc-picker-grid" id="bcPickerGrid"></div>' +
              (isAdd
                ? '<div class="bc-picker-foot">' +
                    '<span class="bc-picker-foot__count" ' +
                        'id="bcPickerCount">已选 0 张</span>' +
                    '<button class="bc-btn bc-btn--mini" ' +
                        'id="bcPickerConfirm" disabled>确定</button>' +
                  '</div>'
                : '') +
            '</div>';
        document.body.appendChild(backdrop);

        const grid = backdrop.querySelector('#bcPickerGrid');
        const search = backdrop.querySelector('#bcPickerSearch');
        const countEl = backdrop.querySelector('#bcPickerCount');
        const confirmBtn = backdrop.querySelector('#bcPickerConfirm');
        // 序号：只有最后一次搜索的响应会被渲染。
        let loadGeneration = 0;

        const close = mountBcModal(backdrop, search);
        backdrop.querySelector('#bcPickerClose')
            .addEventListener('click', close);

        function syncCount() {
            if (!countEl) return;
            countEl.textContent = '已选 ' + picked.length + ' 张';
            if (confirmBtn) confirmBtn.disabled = !picked.length;
        }

        if (confirmBtn) {
            confirmBtn.addEventListener('click', () => {
                if (!picked.length) return;
                const ids = picked.slice();
                close();
                // 空槽只消费一次 —— 批量入池时其余图都是追加。
                if (emptyKey) {
                    const keys = poolEmptySlotKeys(type);
                    const idx = keys.indexOf(emptyKey);
                    if (idx >= 0) keys.splice(idx, 1);
                }
                ids.forEach((id) => {
                    const dims = pickedDims[id] || {};
                    State.pool.refs.push(makePoolRef(id, type, '图库 #' + id,
                        dims.width, dims.height));
                });
                render();
                savePool();
                toast('已新增 ' + ids.length + ' 张' + poolSlotName(type));
            });
            syncCount();
        }

        function load(query) {
            grid.innerHTML = '<div class="bc-picker-hint">加载中…</div>';
            const params = new URLSearchParams();
            if (query) params.set('q', query);
            // 瀑布流的格子比原来的方格大，一屏能看到的图变少了 ——
            // 多取一些，滚动才不至于「翻两下就到头」。
            params.set('limit', '120');
            // 范围锁在**当前项目库**：用户在项目 A 里画图，挑图时就只该
            // 看到 A 里的图。停在「所有图片」时 currentFolderId() 是
            // null，不带参数就是全库。
            const folderId = currentFolderId();
            if (folderId !== null) params.set('folder_id', folderId);
            // 搜索框有 250ms 防抖，两次查询的响应可能乱序到达 ——
            // 用序号丢弃陈旧响应，否则旧结果会盖掉新结果。
            const generation = ++loadGeneration;
            api('/api/picker/images?' + params.toString())
                .then((data) => {
                    if (generation !== loadGeneration) return;
                    const images = (data && data.images) || [];
                    if (!images.length) {
                        grid.innerHTML = '<div class="bc-picker-hint">' +
                            '图库里还没有匹配的图</div>';
                        return;
                    }
                    grid.innerHTML = images.map((image) =>
                        pickerCellHtml(image, picked.indexOf(Number(image.id)) >= 0)
                    ).join('');
                    grid.querySelectorAll('[data-pick-id]').forEach((cell) => {
                        cell.addEventListener('click', () => {
                            const id = Number(cell.dataset.pickId);
                            if (isAdd) {
                                // 多选 —— 切换选中态，不关弹层；确认时批量入池。
                                const at = picked.indexOf(id);
                                if (at >= 0) {
                                    picked.splice(at, 1);
                                    delete pickedDims[id];
                                } else {
                                    picked.push(id);
                                    const pickedImage = images.find(
                                        (img) => Number(img.id) === id);
                                    if (pickedImage) {
                                        pickedDims[id] = {
                                            width: pickedImage.width,
                                            height: pickedImage.height,
                                        };
                                    }
                                }
                                if (picked.indexOf(id) !== -1) {
                                    cell.classList.add('is-on');
                                    addTick(cell);
                                } else {
                                    cell.classList.remove('is-on');
                                    removeTick(cell);
                                }
                                syncCount();
                                return;
                            }
                            const pickedImage = images.find(
                                (img) => Number(img.id) === id);
                            if (mode === 'main') {
                                State.pool.mainImageId = id;
                                State.pool.mainImageWidth = pickedImage
                                    ? pickedImage.width : null;
                                State.pool.mainImageHeight = pickedImage
                                    ? pickedImage.height : null;
                            } else {
                                // 替换那一格 —— **原地**改，编号不变。
                                //
                                // 跟上传替换走的是同一套逻辑，所以「这一格
                                // 同时也是基准主图」的情况也要一样处理
                                // —— 主图得跟着换，否则「图1」和「图2」
                                // 会指向同一张旧图。
                                replaceRef(id, refId, '图库 #' + id, type,
                                    pickedImage ? pickedImage.width : null,
                                    pickedImage ? pickedImage.height : null);
                            }
                            close();
                            render();
                            savePool();
                        });
                    });
                })
                .catch(() => {
                    grid.innerHTML = '<div class="bc-picker-hint">' +
                        '加载失败</div>';
                });
        }

        let timer = null;
        search.addEventListener('input', () => {
            clearTimeout(timer);
            timer = setTimeout(() => load(search.value.trim()), 250);
        });
        load('');
        search.focus();
    }

    /**
     * 给**这一张卡**挑参考图 —— 只从**参考图池**里挑。
     *
     * 跟参考图**池子**里那套的关系：
     *
     *   * 池子是**来源** —— 卡片上的图只能是池子里已经有的；
     *   * 这里改的是**这一张卡**自己的绑定 —— 只有它换。
     *
     * 为什么不在卡片上直接开图库：池子就是这张画布的事实来源
     * （「1 主图 × N 参考图 = N 卡片」）。卡片能绕过池子拿图的话，
     * 配对公式、编号、裂变就都说不清了。
     *
     * 挑完之后要**同步更新**这张卡挂着的 ``params.refs`` ——
     * 生成时真正发给模型的是那份引用表，只改 ``refImageId`` 的话，
     * 出来的图还是照着旧参考图画的。
     *
     * ``slot`` 是**槽位**：
     *
     *   * ``CARD_MAIN_SLOT``（-1）→ 换主图（单选 —— 主图只有一张）；
     *   * ``0`` / ``1`` … → 换**那一槽**的参考图（单选 —— 编号不变，
     *     提示词里的 [图N] 才对得上）；
     *   * ``"add"`` → **新增**参考图（多选 —— 一次挑 N 张全挂上去）。
     */
    function openCardRefPicker(cardId, slot) {
        const card = findCard(cardId);
        if (!card) return;

        const backdrop = document.createElement('div');
        backdrop.className = 'bc-picker-backdrop';
        const isMain = slot === CARD_MAIN_SLOT;
        // 「新增」模式 —— 多选，往这张卡上**追加**参考图。
        const isAdd = slot === 'add';

        // 已经绑在这张卡上的图 —— 多选时标出来，不让重复选。
        const boundIds = isMain ? [] : cardRefIds(card);

        // 选中的那几张（只有「新增」模式用得上）。
        const picked = [];

        backdrop.innerHTML =
            '<div class="bc-picker">' +
              '<div class="bc-picker-head">' +
                '<span class="bc-picker-title">' +
                  (isMain ? '更换基准主图（图1）'
                      : isAdd ? '给这张卡加参考图（可多选）'
                          : '更换这张卡的参考图') +
                '</span>' +
                '<input class="bc-input" id="bcCardPickerSearch" type="text" ' +
                    'placeholder="搜索参考图池" />' +
                '<button class="bc-icon-btn" id="bcCardPickerClose" ' +
                    'title="关闭">✕</button>' +
              '</div>' +
              '<div class="bc-picker-grid" id="bcCardPickerGrid"></div>' +
              // 底栏 —— 「新增」模式才需要：选了几张 + 一个「确定」。
              (isAdd
                ? '<div class="bc-picker-foot">' +
                    '<span class="bc-picker-foot__count" ' +
                        'id="bcCardPickerCount">已选 0 张</span>' +
                    '<button class="bc-btn bc-btn--mini" ' +
                        'id="bcCardPickerConfirm" disabled>确定</button>' +
                  '</div>'
                : '') +
            '</div>';
        document.body.appendChild(backdrop);

        const grid = backdrop.querySelector('#bcCardPickerGrid');
        const search = backdrop.querySelector('#bcCardPickerSearch');
        const countEl = backdrop.querySelector('#bcCardPickerCount');
        const confirmBtn = backdrop.querySelector('#bcCardPickerConfirm');

        const close = mountBcModal(backdrop, search);
        backdrop.querySelector('#bcCardPickerClose')
            .addEventListener('click', close);

        // 「已选 N 张」—— 底栏那个计数。
        function syncCount() {
            if (!countEl) return;
            countEl.textContent = '已选 ' + picked.length + ' 张';
            if (confirmBtn) confirmBtn.disabled = !picked.length;
        }

        // 上传入口已经拿掉了 —— 卡片上的图只能来自池子。要加新图，
        // 先在上方的参考图池里加（池子自己有「从图库挑 / 上传」）。

        if (confirmBtn) {
            confirmBtn.addEventListener('click', () => {
                if (!picked.length) return;
                close();
                addCardRefs(cardId, picked.slice());
                toast('已加 ' + picked.length + ' 张参考图');
            });
            syncCount();
        }

        /**
         * 池子里能挑的图 —— 每条都长成挑图格子认识的形状
         * （``id`` / ``url`` / ``filename``）。
         *
         * 主图槽：基准主图排第一，参考图也在（主图没配时还能从参考
         * 图里挑一张顶上）；参考图槽 / 新增：只列参考图。
         */
        function poolCandidates() {
            const mainId = Number(mainImageId()) || 0;
            const refs = poolRefs().filter((ref) => Number(ref.id) !== mainId);
            const list = [];
            if (mainId) {
                list.push({
                    id: mainId,
                    url: '/api/thumb/' + mainId + '?w=200',
                    filename: '基准主图 · @图1',
                    isMain: true,
                });
            }
            if (isMain) {
                refs.forEach((ref, index) => {
                    list.push({
                        id: Number(ref.id),
                        url: '/api/thumb/' + ref.id + '?w=200',
                        filename: (ref.label || ref.code || ('参考 #' + (index + 1))),
                    });
                });
            } else {
                refs.forEach((ref, index) => {
                    list.push({
                        id: Number(ref.id),
                        url: '/api/thumb/' + ref.id + '?w=200',
                        filename: ref.label || ref.code || ('参考 #' + (index + 1)),
                    });
                });
            }
            return list;
        }

        function load(query) {
            const keyword = String(query || '').trim().toLowerCase();
            let images = poolCandidates();
            if (keyword) {
                images = images.filter((image) =>
                    String(image.filename || '').toLowerCase().includes(keyword));
            }
            if (!images.length) {
                grid.innerHTML = '<div class="bc-picker-hint">' +
                    (poolCandidates().length
                        ? '池子里没有匹配的图'
                        : '参考图池还是空的 —— 先在上方「参考图池」添加图片') +
                    '</div>';
                return;
            }
            grid.innerHTML = images.map((image) => {
                const id = Number(image.id);
                // 已经在这张卡上的 —— 标出来，不让重复选。
                const bound = boundIds.indexOf(id) !== -1;
                const on = bound || picked.indexOf(id) !== -1;
                return pickerCellHtml(image, on);
            }).join('');
            grid.querySelectorAll('[data-pick-id]').forEach((cell) => {
                cell.addEventListener('click', () => {
                    const id = Number(cell.dataset.pickId);

                    if (isAdd) {
                        // 多选 —— 已绑在卡上的图不允许在这里取消勾选：
                        // 这里只负责「新增」，取消要在卡片上删除对应槽位，
                        // 否则角标 / 计数与实际绑定态会脱节。
                        const bound = boundIds.indexOf(id) !== -1;
                        if (bound) {
                            toast('这张图已经在卡片上，要移除请点卡片上的 ✕', 'warn');
                            return;
                        }
                        const at = picked.indexOf(id);
                        if (at >= 0) {
                            picked.splice(at, 1);
                        } else {
                            picked.push(id);
                        }
                        if (picked.indexOf(id) !== -1) {
                            cell.classList.add('is-on');
                            addTick(cell);
                        } else {
                            cell.classList.remove('is-on');
                            removeTick(cell);
                        }
                        syncCount();
                        return;
                    }

                    // 换某一槽 —— 单选，点一下就定。
                    close();
                    setCardRef(cardId, isMain ? CARD_MAIN_SLOT : slot,
                        id);
                });
            });
        }

        let timer = null;
        search.addEventListener('input', () => {
            clearTimeout(timer);
            timer = setTimeout(() => load(search.value.trim()), 250);
        });
        load('');
        search.focus();
    }

    /**
     * 往一张卡片上**上传**若干张参考图。
     *
     * 卡片上的「+」空槽按住 Shift 点（或右键）走这条 —— 一次可以
     * 选多张本地图片，全挂到这张卡上。
     */
    function uploadCardRefs(cardId) {
        // 卡片上的图只能来自参考图池 —— 这个入口已经不再挂到界面上
        // 了，保留函数是为了兼容旧调用方。要加图请先在上方池子里加。
        if (!cardId) return;
        openCardRefPicker(cardId, 'add');
    }

    /* ── 卡片绑定了哪些图 ─────────────────────────────── */
    /* ── 卡片绑定了哪些图 ─────────────────────────────────────── */

    /**
     * 卡片头上的配对公式 —— 「@图1 + @图2 + @图3」。
     *
     * 按**实际绑了几张**算：主图恒为 @图1，参考图从 @图2 起顺延。
     * 一张参考图都没有的时候只显示「@图1」—— 别显示一个指向
     * 空槽位的「@图2」。
     */
    function cardPairingLabel(card) {
        const count = cardRefIds(card).length;
        const parts = ['@图1'];
        for (let i = 0; i < count; i += 1) {
            parts.push('@图' + (i + 2));
        }
        return parts.join(' + ');
    }

    /**
     * 这张卡的**主图**槽。
     *
     * 主图恒为「图1」—— 所有卡片共用同一张，所以它单独一个槽，
     * 不跟参考图混在一个列表里。
     */
    const CARD_MAIN_SLOT = -1;

    /**
     * 把「槽位」的各种写法**归一**成一个数字下标。
     *
     * 支持三种写法：
     *
     *   * ``CARD_MAIN_SLOT``（-1）→ 主图；
     *   * ``0`` / ``1`` / ``2`` … → 第 N 张参考图；
     *   * ``"main"`` / ``"ref"`` → **旧写法**，仍然认：
     *     ``"main"`` 是主图，``"ref"`` 是**第一张**参考图。
     *
     * 为什么要认旧写法：这套函数以前就是按 ``"main"`` / ``"ref"``
     * 两分写的，别处（测试、别的脚本）还可能这么调 —— 突然不认了
     * 会静默地把操作落到错误的槽位上（``"ref"`` 会被当成
     * ``NaN`` 下标），那比报错更难查。
     */
    function normalizeSlot(slot) {
        if (slot === 'main') return CARD_MAIN_SLOT;
        if (slot === 'ref') return 0;
        const index = Number(slot);
        return Number.isFinite(index) ? index : CARD_MAIN_SLOT;
    }

    /**
     * 把一段文字插到 textarea 的**光标处**。
     *
     * 变量按钮（``@图N``）和提示词库（``全部提示词``）走的是同一条路
     * —— 用户在这一行的预期是「往里加一句」，不是「把整段换掉」。
     *
     * 插完光标落在**刚插进去的内容后面** —— 用户接着写就行。
     *
     * 前后各补一个空格：提示词是给模型读的，两段话粘在一起会读成一句。
     */
    function insertAtCaret(area, text) {
        if (!area || !text) return;
        const start = area.selectionStart != null
            ? area.selectionStart : area.value.length;
        const end = area.selectionEnd != null
            ? area.selectionEnd : area.value.length;
        const before = area.value.slice(0, start);
        const after = area.value.slice(end);
        const sep = before && !/\s$/.test(before) ? ' ' : '';
        area.value = before + sep + text + ' ' + after;
        const caret = before.length + sep.length + text.length + 1;
        area.focus();
        if (area.setSelectionRange) {
            area.setSelectionRange(caret, caret);
        }
        // 走一遍 input 的那条路 —— 状态、「实时同步」、
        // 「已修改」标记全都跟着更新。
        area.dispatchEvent(new Event('input', { bubbles: true }));
    }

    /* ── 提示词库下拉 ─────────────────────────────────────────── */

    // 同一时间只开一个。
    let _promptLibrary = null;

    function closePromptLibrary() {
        if (!_promptLibrary) return;
        const current = _promptLibrary;
        _promptLibrary = null;
        if (typeof current.cleanup === 'function') current.cleanup();
        if (current.layer && current.layer.parentNode) {
            current.layer.parentNode.removeChild(current.layer);
        }
        // 悬停卡是独立的一层，面板关掉时它也得跟着走。
        const bar = window.MagpieInputBar;
        if (bar && typeof bar.hidePromptHover === 'function') bar.hidePromptHover();
    }

    function promptLibraryRecords(group, keyword, category) {
        const store = window.MagpiePromptStore;
        if (!store) return [];
        const wanted = category || 'image';
        let records = group === 'favorite'
            ? (typeof store.activeFavorites === 'function'
                ? store.activeFavorites() : store.favorites())
            : store.all();
        if (wanted === 'instruction' || wanted === 'image') {
            // 指令只挑 instruction；画布其余地方只关心图片提示词。
            records = records.filter((r) => (r.category || 'image') === wanted);
        }
        const key = String(keyword || '').trim().toLowerCase();
        if (key) {
            records = records.filter((r) =>
                String(r.title || '').toLowerCase().includes(key)
                || String(r.content || '').toLowerCase().includes(key));
        }
        return records;
    }

    function promptLibraryTime(value) {
        if (!value) return '';
        const then = new Date(value);
        if (isNaN(then.getTime())) return '';
        const diff = Date.now() - then.getTime();
        if (diff < 60000) return '刚刚';
        if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
        if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
        return (then.getMonth() + 1) + '月' + then.getDate() + '日';
    }

    /**
     * 「+ 提示词库」的下拉面板 —— 跟图库输入栏里的「我的提示词」
     * 弹层**同一套长相**（``prompt-list-panel`` 那一组样式）：
     * 标题栏 + 历史/收藏切换 + 搜索框 + 词条列表。
     *
     * 为什么是下拉而不是再开一个窗口：在画布上点一下就要能把旧提示词
     * 插进输入框，弹一个小面板就够；开窗口会把画布盖住，还多一层关闭。
     *
     * 点词条 = **插到光标处**，面板**不关** —— 用户往往要连着插几条。
     *
     * @param {HTMLElement} anchor  面板贴着它展开（就是那颗按钮）。
     * @param {function(object)} onPick  选中一条时调用，参数是整条记录。
     * @param {object} [opts]  ``{category, title}`` —— 不传则是图片提示词库。
     */
    function promptLibraryPoolEntries(record) {
        if (!record) return [];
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
        if (!out.length && (record.category || 'image') === 'instruction') {
            push(record.ref1ImageId, 'fourView');
            push(record.ref2ImageId, 'sellingPoint');
        }
        return out;
    }

    function promptLibraryPoolHint(record) {
        const entries = promptLibraryPoolEntries(record);
        if (!entries.length) return '';
        const labels = {
            fourView: '四视图', person: '人物', mood: '调性', sellingPoint: '卖点',
        };
        const counts = {};
        entries.forEach((e) => { counts[e.slotType] = (counts[e.slotType] || 0) + 1; });
        return ['fourView', 'person', 'mood', 'sellingPoint']
            .filter((t) => counts[t])
            .map((t) => labels[t] + ' ' + counts[t])
            .join(' · ');
    }

    function openPromptLibrary(anchor, onPick, opts) {
        // 再点一次同一颗按钮 = 收起。
        const wasOpen = !!_promptLibrary;
        closePromptLibrary();
        if (wasOpen || !anchor) return;

        const options = opts || {};
        const category = options.category || 'image';
        const label = category === 'instruction'
            ? (options.title || '指令库') : (options.title || '提示词库');
        const itemNoun = category === 'instruction' ? '指令' : '提示词';

        const layer = document.createElement('div');
        layer.className = 'bc-prompt-lib-layer';
        document.body.appendChild(layer);

        const state = { group: 'history', keyword: '' };

        function rowHtml(record) {
            const title = String(record.title || '').trim();
            const coverHtml = record.cover
                ? '<span class="prompt-row__cover">' +
                  '<img src="' + esc(record.cover) + '" alt="" loading="lazy" /></span>'
                : '';
            // 有标题时以标题为主显示（与图库输入栏「我的提示词」一致），
            // 正文退到后面的次级预览行；悬停/点击插入的仍是正文。
            const textHtml = title
                ? '<span class="prompt-row__text prompt-row__text--titled" ' +
                  'title="' + esc(title) + '">' + esc(title) + '</span>' +
                  '<span class="prompt-row__preview" title="' +
                    esc(record.content) + '">' + esc(record.content) + '</span>'
                : '<span class="prompt-row__text" title="' +
                    esc(record.content) + '">' + esc(record.content) + '</span>';
            return '<div class="prompt-row" data-lib-row="' + esc(record.id) + '"' +
                ' data-aib-prompt="' + esc(record.content) + '"' +
                (title
                    ? ' data-aib-prompt-title="' + esc(title) + '"' : '') +
                (record.cover
                    ? ' data-aib-prompt-cover="' + esc(record.cover) + '"' : '') + '>' +
                '<div class="prompt-row__main">' +
                  coverHtml + textHtml +
                '</div>' +
                '<div class="prompt-row__side">' +
                  '<span class="prompt-row__meta">' +
                    promptLibraryTime(record.createdAt) + '</span>' +
                  (category === 'instruction' && promptLibraryPoolHint(record)
                    ? '<span class="prompt-row__pool-meta">' +
                      esc(promptLibraryPoolHint(record)) + '</span>'
                    : '') +
                '</div>' +
              '</div>';
        }

        function listHtml() {
            const records = promptLibraryRecords(state.group, state.keyword, category);
            if (!records.length) {
                const searching = !!state.keyword.trim();
                const title = searching
                    ? '未找到匹配的' + itemNoun
                    : (state.group === 'favorite' ? '暂无收藏的' + itemNoun : '暂无历史' + itemNoun);
                const hint = searching
                    ? '换个关键词试试'
                    : (category === 'instruction'
                        ? (state.group === 'favorite'
                            ? '在指令上点爱心即可收藏'
                            : '去左侧工作区「提示词 → 指令」新建，再点「我的指令」选用')
                        : (state.group === 'favorite'
                            ? '在历史提示词上点爱心即可收藏'
                            : '发送过的生图指令会自动保存在这里'));
                return '<div class="prompt-list-panel__empty">' +
                    '<div class="prompt-list-panel__empty-title">' + title + '</div>' +
                    '<div class="prompt-list-panel__empty-hint">' + hint + '</div>' +
                    '</div>';
            }
            return records.map(rowHtml).join('');
        }

        function tabHtml(key, label, count) {
            const active = state.group === key;
            return '<button type="button" class="prompt-panel-tab' +
                (active ? ' prompt-panel-tab--active' : '') +
                '" data-lib-tab="' + key + '">' +
                '<span class="prompt-panel-tab__label">' + label + '</span>' +
                '<span class="prompt-panel-tab__count">' + count + '</span>' +
                '</button>';
        }

        function render() {
            const total = promptLibraryRecords(state.group, state.keyword, category).length;
            layer.innerHTML =
                '<div class="prompt-list-panel bc-prompt-lib" id="bcPromptLib">' +
                  '<div class="prompt-list-panel__header">' +
                    '<div class="prompt-list-panel__heading">' +
                      '<span class="prompt-list-panel__title">' + label + '</span>' +
                      '<span class="prompt-list-panel__count">' + total + '</span>' +
                    '</div>' +
                    '<div class="prompt-list-panel__heading-actions">' +
                      '<button type="button" class="prompt-list-panel__close" ' +
                        'data-lib-close aria-label="关闭" title="关闭">✕</button>' +
                    '</div>' +
                  '</div>' +
                  '<div class="prompt-panel-tabs">' +
                    tabHtml('history', '历史' + itemNoun,
                        promptLibraryRecords('history', '', category).length) +
                    tabHtml('favorite', '我的收藏',
                        promptLibraryRecords('favorite', '', category).length) +
                  '</div>' +
                  '<div class="prompt-panel-search">' +
                    '<input type="text" class="prompt-panel-search__input" ' +
                      'id="bcPromptLibSearch" value="' + esc(state.keyword) + '" ' +
                      'placeholder="搜索' + itemNoun + '..." autocomplete="off" />' +
                  '</div>' +
                  '<div class="prompt-list-panel__list" id="bcPromptLibList">' +
                    listHtml() +
                  '</div>' +
                  '<div class="prompt-list-panel__footer">' +
                    '<span class="prompt-list-panel__hint">' +
                    (category === 'instruction'
                        ? '点击词条将替换需求文本与参考图池'
                        : '点击词条插入到光标处') +
                    '</span>' +
                  '</div>' +
                '</div>';
            position();
        }

        function bindHover() {
            // 跟输入栏的「我的提示词」用**同一张**悬停卡（全文 + 生成过
            // 的图片缩略图）—— 别在这里再写一套。
            const bar = window.MagpieInputBar;
            const list = layer.querySelector('#bcPromptLibList');
            if (bar && typeof bar.bindPromptHoverCard === 'function' && list) {
                bar.bindPromptHoverCard(list);
            }
        }

        function renderList() {
            const list = layer.querySelector('#bcPromptLibList');
            if (list) list.innerHTML = listHtml();
            bindHover();
        }

        function position() {
            const panel = layer.querySelector('.prompt-list-panel');
            if (!panel) return;
            const rect = anchor.getBoundingClientRect();
            const panelRect = panel.getBoundingClientRect();
            const offset = 6;
            const padding = 8;
            let top = rect.bottom + offset;
            if (top + panelRect.height > window.innerHeight - padding) {
                top = rect.top - panelRect.height - offset;
            }
            if (top < padding) top = padding;
            let left = rect.left;
            if (left + panelRect.width > window.innerWidth - padding) {
                left = window.innerWidth - padding - panelRect.width;
            }
            if (left < padding) left = padding;
            layer.style.left = left + 'px';
            layer.style.top = top + 'px';
        }

        function onLayerClick(event) {
            const tab = event.target.closest('[data-lib-tab]');
            if (tab) {
                const search = layer.querySelector('#bcPromptLibSearch');
                const caret = search
                    ? { start: search.selectionStart, end: search.selectionEnd }
                    : null;
                state.group = tab.dataset.libTab;
                render();
                const next = layer.querySelector('#bcPromptLibSearch');
                if (next) {
                    next.focus();
                    if (caret) {
                        try { next.setSelectionRange(caret.start, caret.end); }
                        catch (err) {}
                    }
                }
                return;
            }
            if (event.target.closest('[data-lib-close]')) {
                closePromptLibrary();
                return;
            }
            const row = event.target.closest('[data-lib-row]');
            if (row) {
                const store = window.MagpiePromptStore;
                const record = store && store.all().find((r) =>
                    String(r.id) === String(row.dataset.libRow));
                if (record && typeof onPick === 'function') {
                    // 传整条记录：指令分支要正文 + 四模块池图一起用；
                    // 图片提示词分支自己取 record.content，行为不变。
                    const picked = onPick(record);
                    if (category !== 'instruction'
                        && typeof toast === 'function') {
                        toast('已插入' + itemNoun);
                    }
                    void picked;
                }
            }
        }

        function onLayerInput(event) {
            if (!event.target || event.target.id !== 'bcPromptLibSearch') return;
            state.keyword = event.target.value;
            renderList();
        }

        function onDocMouseDown(event) {
            if (layer.contains(event.target)) return;
            if (anchor === event.target || anchor.contains(event.target)) return;
            closePromptLibrary();
        }

        function onKeyDown(event) {
            if (event.key !== 'Escape') return;
            // 弹窗栈里有更高层的挑图弹层时，让最顶层先关。
            if (bcModalStack.length) return;
            closePromptLibrary();
        }

        layer.addEventListener('click', onLayerClick);
        layer.addEventListener('input', onLayerInput);
        document.addEventListener('mousedown', onDocMouseDown);
        document.addEventListener('keydown', onKeyDown);

        _promptLibrary = {
            layer: layer,
            cleanup: () => {
                document.removeEventListener('mousedown', onDocMouseDown);
                document.removeEventListener('keydown', onKeyDown);
            },
        };

        render();
        bindHover();
        const search = layer.querySelector('#bcPromptLibSearch');
        if (search) search.focus();
    }

    /**
     * 这张卡的**引用表** —— 主图在第 0 位，参考图顺延。
     *
     * 这是一份**稠密**（没有空洞）的列表，而且它的**下标就是图号**：
     * 第 0 位是「图1」，第 1 位是「图2」，以此类推。
     *
     * 为什么必须跟下标对齐：生成时后端把这份表**原样**发给模型
     * （``gallery.py::_build_card_payload`` 读 ``params.refs``），
     * 提示词里的 ``[图N]`` 指的是**这份表的第 N-1 位**
     * （``reference_hints.build_reference_block``）。后端还会把
     * 解析不出来的条目**丢掉**重新编号 —— 所以界面上的图号必须
     * 跟模型看到的位置**完全一致**，否则提示词里的标记会指错图。
     *
     * 老卡片没有 ``refs``，按摘要字段兜底建一份 —— 那些卡不该
     * 因为缺一份引用表就变成「没绑参考图」。
     */
    function cardRefTable(card) {
        const refs = Array.isArray(card.params && card.params.refs)
            ? card.params.refs
                  .filter((r) => r && typeof r === 'object' && r.value !== null &&
                      r.value !== undefined && r.value !== '')
                  .map((r) => ({ kind: r.kind || 'id', value: String(r.value) }))
            : [];
        if (refs.length) return refs;
        if (card.mainImageId) {
            refs.push({ kind: 'id', value: String(card.mainImageId) });
        }
        if (card.refImageId) {
            refs.push({ kind: 'id', value: String(card.refImageId) });
        }
        return refs;
    }

    /**
     * 这张卡的**主图 id** —— 「图1」。
     *
     * 主图就是引用表的第 0 位（老卡片退回摘要字段）。
     */
    function cardMainId(card) {
        const refs = cardRefTable(card);
        if (refs.length) return Number(refs[0].value) || 0;
        return Number(card.mainImageId) || 0;
    }

    /**
     * 这张卡绑定的**参考图 id 列表**（不含主图）。
     *
     * 这是「这张卡有哪些参考图」的**唯一**真相来源 —— 渲染、
     * 换图、删图、编号全走它，别处别再各算各的。
     *
     * 「参考图」= 引用表里第 1 位起的那些（对应「图2」「图3」…）。
     */
    function cardRefIds(card) {
        if (!card) return [];
        const refs = Array.isArray(card.params && card.params.refs)
            ? card.params.refs
            : [];

        // 引用表的第一位是主图 —— 参考图从第二位开始。
        const ids = refs
            .slice(1)
            .map((r) => (r && typeof r === 'object' ? r.value : r))
            .filter((value) => value !== null && value !== undefined && value !== '')
            .map((value) => Number(value))
            .filter((value) => Number.isFinite(value));

        if (ids.length) return ids;

        // 老卡片：只有摘要字段。
        const single = Number(card.refImageId);
        return Number.isFinite(single) && single ? [single] : [];
    }

    /**
     * 这张卡的参考图**槽位**列表 —— 渲染缩略图条时用。
     *
     * ``index`` 是**这张卡自己的**参考图下标（0 = 第 1 张参考图
     * = 「图2」）。它跟引用表里的位置**差一位** —— 引用表第 0 位
     * 是主图，槽位 0 是第一张参考图。
     */
    function cardRefEntries(card) {
        return cardRefIds(card).map((id, index) => ({ id: id, index: index }));
    }

    /**
     * 把一张卡片的参考图绑定改成新的。
     *
     * ``slotIndex`` 是**槽位下标**：
     *
     *   * ``CARD_MAIN_SLOT``（-1）→ 基准主图 / 图1；
     *   * ``0`` / ``1`` / ``2`` … → 这张卡的第 1 / 2 / 3 张参考图
     *     （对应提示词里的「图2」「图3」「图4」）。
     *
     * 关键：**引用表也要跟着改**。
     *
     * 卡片生成时真正发给模型的是 ``params.refs``（一份「图库 id 列表」）
     * —— ``mainImageId`` / ``refImageId`` 只是**给界面看的**摘要字段。
     * 只改摘要不改引用表，出来的图还是照着**旧**参考图画的，
     * 用户会以为「换了没生效」。
     *
     * 所以这里两边一起改：
     *
     *   * 主图 → 引用表的**第一位**（主图占「图1」）；
     *   * 参考图 → 引用表里**它原来所在的那一位**（保持顺序，
     *     提示词里的 [图N] 才对得上）。
     *
     * 引用表里找不到这一位的，就退到「主图之后第一位」。
     */
    function setCardRef(cardId, slotIndex, imageId) {
        const card = findCard(cardId);
        if (!card) return;

        slotIndex = normalizeSlot(slotIndex);

        const params = Object.assign({}, card.params || {});
        const refs = cardRefTable(card);
        const isMain = slotIndex === CARD_MAIN_SLOT;

        if (isMain) {
            // 主图 → 引用表第一位。
            if (refs.length) {
                refs[0] = { kind: 'id', value: String(imageId) };
            } else {
                refs.unshift({ kind: 'id', value: String(imageId) });
            }
        } else {
            // 参考图 → 引用表里**主图之后**的那一位。
            //
            // 槽位下标 0 = 第一张参考图 = 引用表的第 1 位。
            // 引用表是空的（老卡片 / 从没绑过图）时先垫上主图占位 ——
            // 否则 push 会把参考图放进第 0 位（主图槽），
            // cardRefIds() 从第 1 位起切片就把它整张吞掉。
            const index = slotIndex + 1;
            const mainRef = card.mainImageId
                ? String(card.mainImageId)
                : (mainImageId() ? String(mainImageId()) : '');
            while (refs.length < index) {
                refs.push({ kind: 'id', value: mainRef });
            }
            if (index < refs.length) {
                refs[index] = { kind: 'id', value: String(imageId) };
            } else {
                refs.push({ kind: 'id', value: String(imageId) });
            }
        }

        params.refs = refs;

        const body = {
            params: params,
        };
        if (isMain) {
            body.mainImageId = imageId;
        } else {
            // 摘要字段存**第一张**参考图 —— 单值列只放得下一张，
            // 但它得指向「图2」那张，界面上别的代码还要读它。
            body.refImageId = Number(refs[1] ? refs[1].value : 0) || null;
        }

        // 本地先改 —— 用户马上看到新图，不用等网络。
        card.params = params;
        if (isMain) {
            card.mainImageId = imageId;
        } else {
            card.refImageId = Number(refs[1] ? refs[1].value : 0) || null;
        }

        api('/api/batch/cards/' + encodeURIComponent(cardId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }).catch((err) => {
            console.warn('[magpie] 卡片参考图保存失败', err);
            toast('参考图没能存住', 'error');
        });

        render();
    }

    /**
     * 往一张卡片上**追加**若干张参考图。
     *
     * 多选图库弹层走这条 —— 一次挑 N 张，全挂上去。
     *
     * 追加而不是覆盖：用户已经绑好的图不该被这次操作冲掉。
     */
    function addCardRefs(cardId, imageIds) {
        const card = findCard(cardId);
        if (!card) return;
        const incoming = (imageIds || [])
            .map((id) => Number(id))
            .filter((id) => Number.isFinite(id) && id > 0);
        if (!incoming.length) return;

        const params = Object.assign({}, card.params || {});
        const refs = cardRefTable(card);

        // 主图那一位必须有 —— 没有就先把主图补上（引用表第一位是主图）。
        if (!refs.length && card.mainImageId) {
            refs.push({ kind: 'id', value: String(card.mainImageId) });
        }
        // 一张都没有的话，第一位空着给主图，第二位开始才是参考图。
        while (refs.length < 1) refs.push({ kind: 'id', value: '' });

        const existing = refs
            .slice(1)
            .map((r) => String(r.value));
        incoming.forEach((id) => {
            // 同一张图不挂两次 —— 重复引用没有意义，还会让编号变乱。
            if (existing.indexOf(String(id)) !== -1) return;
            refs.push({ kind: 'id', value: String(id) });
            existing.push(String(id));
        });

        params.refs = refs;

        const body = { params: params };
        // 摘要字段指向第一张参考图。
        const firstRef = refs[1] ? Number(refs[1].value) : null;
        body.refImageId = firstRef || null;

        card.params = params;
        card.refImageId = firstRef;

        api('/api/batch/cards/' + encodeURIComponent(cardId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }).catch((err) => {
            console.warn('[magpie] 卡片参考图保存失败', err);
            toast('参考图没能存住', 'error');
        });

        render();
    }

    /**
     * 把一张卡片上的某个参考图**摘掉**（删除按钮）。
     *
     * 跟 ``setCardRef`` 是一对：一个「换成别的」，一个「干脆不要了」。
     *
     * 关键：**引用表也要跟着改** —— 理由跟 ``setCardRef`` 一样。
     * 生成时真正发给模型的是 ``params.refs``；只把摘要字段
     * （``mainImageId`` / ``refImageId``）清掉，引用表里那张图
     * 还在，出来的图照样照着它画 —— 用户会以为「删了没生效」。
     *
     * 删的语义：
     *
     *   * 删主图 → 引用表第一位（主图的位置）也一起摘掉；
     *   * 删参考图 → 引用表里它原来所在的那一位摘掉，**顺序不变**
     *     （剩下的参考图不会往前挪，提示词里的 [图N] 才对得上）。
     *
     * 删主图**不会**动参考图 —— 两张图是各自独立的绑定。
     */
    function clearCardRef(cardId, slotIndex) {
        const card = findCard(cardId);
        if (!card) return;

        slotIndex = normalizeSlot(slotIndex);

        const params = Object.assign({}, card.params || {});
        const refs = cardRefTable(card);
        const isMain = slotIndex === CARD_MAIN_SLOT;

        if (isMain) {
            // 主图 → 引用表第一位。
            refs.splice(0, 1);
        } else {
            // 参考图 → 引用表里**主图之后**的那一位。
            //
            // 槽位下标 0 = 第一张参考图 = 引用表的第 1 位。
            const index = slotIndex + 1;
            if (index >= 0 && index < refs.length) refs.splice(index, 1);
        }

        params.refs = refs;

        const body = {
            params: params,
        };
        if (isMain) {
            body.mainImageId = null;
        } else {
            // 摘要字段跟着指向**新的**第一张参考图。
            body.refImageId = refs[1] ? Number(refs[1].value) || null : null;
        }

        // 本地先改 —— 用户马上看到空槽，不用等网络。
        card.params = params;
        if (isMain) {
            card.mainImageId = null;
        } else {
            card.refImageId = refs[1] ? Number(refs[1].value) || null : null;
        }

        api('/api/batch/cards/' + encodeURIComponent(cardId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }).catch((err) => {
            console.warn('[magpie] 卡片参考图移除失败', err);
            toast('参考图没能移除', 'error');
        });

        render();
    }

    /**
     * 第三方抓取服务设置 —— 亚马逊 IP 风控时唯一能自动抓的路。
     *
     * 密钥不回收显示（服务端只存哈希式的 ``hasScrapeApiKey``），
     * 所以留空表示「不改」。
     */
    function openAmazonSettings() {
        const backdrop = document.createElement('div');
        backdrop.className = 'bc-picker-backdrop';
        backdrop.innerHTML =
            '<div class="bc-picker" style="width:min(480px,92vw)">' +
              '<div class="bc-picker-head">' +
                '<span style="flex:1;font-size:13px;font-weight:700">' +
                    '第三方抓取服务</span>' +
                '<button class="bc-icon-btn" id="bcSettingsClose" ' +
                    'title="关闭">✕</button>' +
              '</div>' +
              '<div style="padding:14px;display:flex;flex-direction:column;' +
                  'gap:10px">' +
                '<div class="bc-step-hint" style="margin:0">' +
                  '亚马逊会按 IP 风控，直抓经常被拦。填一个抓取服务' +
                  '（Rainforest / ScraperAPI 之类）的地址和密钥，' +
                  '提取就会走它。</div>' +
                '<input class="bc-input" id="bcScrapeUrl" type="text" ' +
                    'placeholder="抓取服务地址（留空=直抓）" />' +
                '<input class="bc-input" id="bcScrapeKey" type="password" ' +
                    'placeholder="密钥（留空=不修改）" />' +
                '<div style="display:flex;gap:8px;justify-content:flex-end">' +
                  '<button class="bc-btn" id="bcSettingsCancel">取消</button>' +
                  '<button class="bc-btn bc-btn--primary" id="bcSettingsSave">' +
                    '保存</button>' +
                '</div>' +
              '</div>' +
            '</div>';
        document.body.appendChild(backdrop);

        const urlInput = backdrop.querySelector('#bcScrapeUrl');
        const keyInput = backdrop.querySelector('#bcScrapeKey');

        const close = mountBcModal(backdrop, urlInput);
        backdrop.querySelector('#bcSettingsClose')
            .addEventListener('click', close);
        backdrop.querySelector('#bcSettingsCancel')
            .addEventListener('click', close);

        api('/api/amazon/settings').then((data) => {
            if (data && urlInput) urlInput.value = data.scrapeApiUrl || '';
        }).catch((err) => {
            console.warn('[magpie] 抓取服务配置加载失败', err);
            if (urlInput) urlInput.placeholder = '配置加载失败，可直接填写后保存';
        });

        backdrop.querySelector('#bcSettingsSave')
            .addEventListener('click', () => {
                const body = { scrapeApiUrl: urlInput ? urlInput.value : '' };
                if (keyInput && keyInput.value.trim()) {
                    body.scrapeApiKey = keyInput.value.trim();
                }
                api('/api/amazon/settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                }).then(() => {
                    close();
                    toast('已保存抓取服务配置');
                }).catch(() => toast('保存失败', 'error'));
            });
    }

    });
