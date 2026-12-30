/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 状态与基础工具

画布的状态（``State``）、按 id 的卡片索引、参考图池的便捷访问、
模型选项（与输入栏同源），以及全局生成参数的落库。

这一层是**最底层** —— 它不依赖任何别的分段。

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

    /* ── __header__ ─────────────────────────────── */
    const State = {
        canvasId: '',
        canvas: null,
        cards: [],
        // 参考图池。**落库**（``batch_canvas_refs``）—— 画布和图库助手
        // 是同一工作区的两端，池子只活在浏览器内存的话，刷新一次
        // 两端就对不上了，「自动绑定」也就无从谈起。
        pool: { mainImageId: null, refs: [] },
        // 固定槽位矩阵里的空槽（纯内存，落库只存已选图）。
        // 键为 slotType，值是一组唯一槽位 key。
        poolEmptySlots: { person: [], mood: [], sellingPoint: [] },
        // 网格列数（6 / 5 / 4 / 3）。
        gridCols: 5,
        generating: false,
        subscribed: false,
        uploading: false,  // 上传进行中
        error: '',         // 后端连不上的原因
        // 进度卡的秒级刷新定时器。百分比是**模拟推进**的（按已用
        // 时间算），所以生成中的卡片要每秒重画一次 —— 和图库那张
        // 进度卡同一套节奏。
        progressTimer: null,
        // 画布级的生成参数。
        //
        // 这是**默认值** —— 每张卡片还有自己的参数，改卡片只影响自己。
        //
        // 形状和图库输入栏**一模一样**：``model`` + ``count`` + 一张
        // 「参数 id → 值」的平铺表（``size`` / ``resolution`` /
        // ``quality`` / ``seed`` …）。哪些参数存在、有什么选项，
        // 由**当前模型**决定（``MagpieModelConfig.getCompatibleParams``），
        // 所以画布和输入栏对同一个模型给出的选项永远相同。
        params: {
            model: '',
            count: 1,
        },
        // 画布级的**全局提示词** —— 一段所有卡片共用的提示词。
        //
        // 它**不在** ``params`` 里，有两个原因：
        //
        //   1. ``applyModelParams()`` 在换型号时会删掉所有不在参数
        //      id 列表里的键 —— 放 ``params`` 的话，用户换个型号，
        //      写好的全局提示词就被清空了。
        //   2. ``params`` 会被 ``merge_card_params`` 整个发给上游
        //      模型 —— 提示词混进去就成了每次生图都带的「莫名其妙
        //      的话」。
        //
        // 它也**不在**卡片的 ``params`` 里 —— 同一个道理。
        globalPrompt: '',
        // 已经套用到卡片上的那一版 —— 跟 ``globalPrompt`` 比一下，
        // 就知道「改了但还没套用」。
        globalPromptApplied: '',
        // 全局提示词拼到**前面**还是**后面**。
        //
        // ``"append"``（默认）—— 追加到后面。适合「所有图都要遵守的
        // 那句话」：它不会打断卡片自己的具体描述。
        // ``"prepend"`` —— 拼到前面。适合「整体风格」这类约束：
        // 风格放在最前面，模型先看到。
        globalPromptMode: 'append',
        // 提示词面板当前是**哪种模式**。
        //
        // ``"skill"``（默认）—— 文本生成：写要求、「我的指令」选预设、
        // 让模型生成提示词并自动裂变成卡片。
        // ``"global"`` —— 全局提示词：写一次，套用到所有卡片。
        // ``"fission"`` —— 裂变成卡片：粘一段，切成一张张卡片。
        //
        // 它是**界面状态**，不是画布数据 —— 刷新页面回到默认的
        // 「文本生成」。三种模式的草稿各存一份（globalPrompt /
        // fissionDraft / skillInput），切走了再切回来东西还在。
        promptMode: 'skill',
        // 「裂变成卡片」输入框里的内容。
        //
        // 只活在内存里 —— 它是**待处理**的素材，不是画布的一部分。
        // 用户粘进去、点「裂变成卡片」，内容就变成卡片了；不点就
        // 不该占地方。
        fissionDraft: '',
        // 「AI 裂变」要裂出几张卡片。
        //
        // 默认 6 —— 图池里通常有 5～10 张参考图，裂出的卡片比参考图
        // 少一点才审得过来。它只活在内存里：它描述的是「这一次想裂
        // 几张」，不是画布的数据。
        aiFissionCount: 6,
        // 画布内 Skill 生成（图库助手同款 Skill + 文本模型）。
        // 对话输入是它专用的「补充要求」草稿，和全局提示词分开 ——
        // 全局提示词会实时同步给所有跟随卡片，不该被对话冲掉。
        skillName: '',
        skillInput: '',
        // /api/skills 返回的技能清单。
        skills: [],
        // 画布内「文本生成」持续对话 —— 绑定一条 chat_sessions 会话，
        // 与图库助手共用历史 / SSE / 停止机制，刷新页面对话还在。
        skillSessionId: '',
        skillMessages: [],   // [{role, text, reasoning, status, error, turnId}]
        skillTurnId: '',
        skillMode: 'append', // 追加到画布 / 替换画布卡片（默认追加）
        skillStream: null,
        // 这张画布的文本生成历史会话（「新建对话」开出来的旧会话）
        // —— 点「历史对话」现拉 /text-sessions 填这里，可切回任意一条。
        skillSessions: [],
        skillHistoryOpen: false,
        skillHistoryLoading: false,
        // 历史里「待确认删除」的那一条（就地确认，和图库助手一致）
        skillHistoryConfirmId: '',
        // 当前激活的文本模型（/api/chat/models 的 defaultModel / defaultModelName）。
        textModel: '',
        textModelName: '',
        // 弹层状态（与图库助手 chat-skill-pop 同源）。
        skillMenuOpen: false,
        skillMenuTab: 'general',
        skillMenuQuery: '',
        skillRename: '',
        skillRenameText: '',
        _skillMenuNode: null,
        // 流式生成中的状态：思考过程、正文预览、是否忙碌。
        // 计时口径和图库助手 ActivityRow 一致：startedAt 起表，
        // 结束后把耗时冻结在 elapsedMs 上。
        skillBusy: false,
        skillThinking: '',
        skillPreview: '',
        skillThinkingOpen: true,
        skillStartedAt: 0,
        skillElapsedMs: 0,
        _skillTimer: null,
        // 当前正在跑的 SSE 流，供「停止」用。
        _skillStream: null,
        // 全局提示词是不是**实时同步**给「跟随全局」的卡片。
        //
        // 默认**开** —— 「全局」两个字就该是这个意思：用户在顶部
        // 改一句，下面所有还在跟随的卡片立刻跟上。
        //
        // 关掉它就退回旧行为：改了要点「应用到全部卡片」才生效。
        // 两种模式都留着 —— 用户要「改一句就冲掉十张卡」的场合
        // 确实存在（比如临时换一批完全不同的描述）。
        autoSyncGlobal: true,
        // 参考图池的视图状态：主图槽 / 参考图队列的折叠与否。
        //
        // 只活在内存里 —— 它是**这一次浏览**的界面状态，不该落库。
        poolCollapsed: false,
        // 卡片区当前是不是折叠的。
        cardsCollapsed: false,
        // 按 id 索引的卡片表。
        //
        // 旧代码到处用 ``State.cards.find(c => c.id === cardId)`` 找卡片
        // —— 那是一次线性扫描。而这些查找发生在**每一次输入事件**里
        // （提示词框每敲一个字就找一次）、在每一轮的进度刷新里。
        // 一张画布几十张卡，找一次就是几十次比较。
        //
        // 这张 Map 让查找变成 O(1)。它和 ``cards`` 一起维护。
        cardIndex: new Map(),
        // 索引是为**哪一张数组**建的 —— 用来发现「数组被换掉了，
        // 索引没跟上」的情况（见 ``findCard``）。
        cardIndexSource: null,
        cardIndexLength: -1,
        // ── 编排状态 ────────────────────────────────────────
        //
        // **选中的卡片**（多选批量操作用）。
        //
        // 只活在内存里 —— 「选中」是**这一次浏览**的动作，不是画布的
        // 属性。用户刷新页面，不该发现自己上次选中的五张卡还亮着。
        //
        // 用 ``Set`` 而不是数组 —— 选中/取消是 O(1)，而「这次操作要
        // 处理哪几张」往往要反复问。
        selected: new Set(),
        // 拖拽排序的中间状态。
        //
        // ``dragId``   正在被拖的那张卡（null = 没在拖）
        // ``dragOverId`` 悬停到的那张卡 —— 用来画插入位指示线
        //
        // 拖拽过程中**不能**触发 ``render()`` —— 全量重画会把
        // 正在拖的元素从 DOM 里换掉，拖拽就断了。所以这几项只能
        // 就地改 class，不能走 render。
        dragId: null,
        dragOverId: null,
        // 卡片区的筛选 / 排序 / 搜索。
        //
        // ``filter``  ``"all"`` | ``"ready"`` | ``"generating"`` |
        //           ``"completed"`` | ``"failed"`` | ``"detached"``
        // ``sort``    ``"slot"``（画布顺序，默认）| ``"status"`` |
        //           ``"model"`` | ``"title"``
        // ``search``  搜索词 —— 匹配卡片标题与提示词
        //
        // 全是**界面状态**，不落库。筛选**只影响显示** —— 批量操作
        // 始终作用于「显式选中」的卡，不作用于「筛出来的」卡。
        filter: 'all',
        sort: 'slot',
        search: '',
        // 搜索框的**防抖**定时器。
        //
        // 为什么需要：搜索每敲一键都要重画**整个卡片网格**。原来没有
        // 防抖 —— 敲十个字就是十次全量重画（每次都是几十张卡的
        // innerHTML 重建 + 重新绑定监听器）。
        //
        // 防抖 300ms：用户连续打字时只重画**最后**那一次，手感不变
        // （筛选条不整块重画，光标不会丢），开销降到 1/N。
        //
        // 声明在这里而不是运行时动态挂 —— 声明过的字段能被静态检查
        // 看见，不会变成一个「不知道从哪冒出来的」属性。
        searchTimer: null,
        // 删除的**后悔药** —— 一张卡 + 它原本的位置。
        //
        // ``undoCard``  { card: 卡片快照, slot: 原位置 }
        //
        // 只留一张：用户连着删两张时，第二次删除会把第一次的
        // 后悔药冲掉 —— 那是对的，最新的那次最需要能撤销。
        undoCard: null,
        undoCardTimer: null,
        duplicateRejected: new Set(),
        // 每张卡预览区当前查看的是哪一张结果图（多结果切换时记忆）。
        previewImageByCard: {},
        // 池子的**后悔药** —— 删参考图、清空、取消勾选都能撤。
        //
        // ``undoPool`` { label: 提示文案, restore: fn }
        //
        // 跟 ``undoCard`` 一样只留一张：最新的那次操作最需要能撤销。
        undoPool: null,
    };

    /**
     * 重建按 id 索引的卡片表。
     *
     * 卡片数量不大（几十张），整张重建一次比「就地增量维护」更简单，
     * 也更不容易出错。
     */
    function reindexCards() {
        const index = State.cardIndex;
        index.clear();
        const cards = State.cards;
        for (let i = 0; i < cards.length; i++) {
            index.set(cards[i].id, cards[i]);
        }
        State.cardIndexSource = cards;
        State.cardIndexLength = cards.length;
    }

    /**
     * 索引还是新的吗？
     *
     * 卡片数组有两条路会变：整份换掉（``loadCanvas``）和增删
     * （加卡片、删卡片）。前一种换了数组对象，后一种改了长度 ——
     * 两种都靠这两个字段认出来。
     *
     * 认出来就重建一次索引。为什么不干脆每次都重建：那正是要避免的
     * 每次线性扫描。靠「数组对象 + 长度」判断，两个字段就够了 ——
     * 卡片一旦建好，它的 id 就不会再变。
     */
    function cardIndexIsFresh() {
        return State.cardIndexSource === State.cards
            && State.cardIndexLength === State.cards.length;
    }

    /** 按 id 找卡片 —— 找不到就是 ``undefined``。 */
    function findCard(cardId) {
        if (!cardIndexIsFresh()) reindexCards();
        return State.cardIndex.get(cardId);
    }

    /**
     * 切换画布 / 新建画布时清理只属于「上一次浏览」的界面状态。
     *
     * 选中、筛选、搜索、撤销快照若不清理，会带着上一张画布的卡片 id
     * 或参考图状态跑到新画布上，导致批量操作误删、莫名过滤。
     */
    function resetCanvasUiState() {
        State.selected.clear();
        State.filter = 'all';
        State.sort = 'slot';
        State.search = '';
        if (State.searchTimer) {
            window.clearTimeout(State.searchTimer);
            State.searchTimer = null;
        }
        if (State.undoCardTimer) {
            window.clearTimeout(State.undoCardTimer);
            State.undoCardTimer = null;
        }
        State.undoCard = null;
        if (State.undoPoolTimer) {
            window.clearTimeout(State.undoPoolTimer);
            State.undoPoolTimer = null;
        }
        State.undoPool = null;
        State.dragId = null;
        State.dragOverId = null;
        State.previewImageByCard = {};
        State.duplicateRejected.clear();
        State.pool = { mainImageId: null, refs: [] };
        resetPoolEmptySlots();
        State.globalPrompt = '';
        State.globalPromptApplied = '';
        if (State._globalPromptTimer) {
            window.clearTimeout(State._globalPromptTimer);
            State._globalPromptTimer = null;
        }
        if (typeof cancelPendingPoolSave === 'function') {
            cancelPendingPoolSave();
        }
        // 对话状态按 canvasId 走 —— 切画布时由 loadCanvas 重新拉绑定会话；
        // 这里只停掉上一张画布的流，不清空历史，免得闪一下空白。
        if (State.skillStream && typeof State.skillStream.disconnect === 'function') {
            State.skillStream.disconnect();
        }
        State.skillStream = null;
        State.skillBusy = false;
        State.skillHistoryOpen = false;
        State.skillHistoryConfirmId = '';
        State.skillSessions = [];
    }

    function esc(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    /* ── 池子的便捷访问 ─────────────────────────────── */
    /* ── 池子的便捷访问 ────────────────────────────────────────── */

    /** 固定槽位类型：四视图直接绑定 mainImageId，其余落在 refs[].slotType。 */
    const SLOT_TYPES = ['fourView', 'person', 'mood', 'sellingPoint', 'ref'];
    const SLOT_EMPTY_GROUPS = ['person', 'mood', 'sellingPoint'];

    /** 槽位类型对应的分类名 —— 供 category / 提示词 / 下游统一使用。 */
    const SLOT_CATEGORIES = {
        fourView: '主图',
        person: '人物',
        mood: '调性图',
        sellingPoint: '卖点图',
        ref: '参考图',
    };

    function poolSlotCategory(slotType) {
        return SLOT_CATEGORIES[slotType] || '参考图';
    }

    /** 池子里的参考图（数组副本，可安全遍历）。 */
    function poolRefs() {
        return (State.pool && State.pool.refs) || [];
    }

    /** 基准主图的图库 id（没有就是 null）。 */
    function mainImageId() {
        return (State.pool && State.pool.mainImageId) || null;
    }

    /** 池子里**被勾选**的参考图 —— 只有它们参与批量生成。 */
    function selectedRefs() {
        return poolRefs().filter((ref) => ref.selected !== false);
    }

    /** 旧内存池子的 ref 没有 slotType 时按兼容类型归位。 */
    function normalizePoolSlotTypes() {
        poolRefs().forEach((ref) => {
            if (!ref) return;
            let type = SLOT_TYPES.indexOf(ref.slotType) >= 0
                ? ref.slotType : 'ref';
            // 兼容旧库 / 旧后端（没有 slot_type 列，只存了 category）：
            // 按分类名把图放回对应槽位，避免又掉进「旧参考图」。
            if (type === 'ref' && ref.category) {
                const category = String(ref.category);
                if (category === '人物') type = 'person';
                else if (category === '调性图' || category === '调性') type = 'mood';
                else if (category === '卖点图' || category === '卖点') {
                    type = 'sellingPoint';
                }
            }
            ref.slotType = type;
            if (type !== 'ref') ref.category = poolSlotCategory(type);
        });
    }

    function resetPoolEmptySlots() {
        State.poolEmptySlots = { person: [], mood: [], sellingPoint: [] };
    }

    /** 按槽位类型取已落图的 ref；fourView 走 mainImageId。 */
    function poolSlotsByType(type) {
        if (type === 'fourView') return [];
        normalizePoolSlotTypes();
        return poolRefs().filter((ref) => ref.slotType === type);
    }

    function poolEmptySlotKeys(type) {
        if (!State.poolEmptySlots) resetPoolEmptySlots();
        return State.poolEmptySlots[type] || [];
    }

    let _poolSlotSeed = 1;
    function nextPoolSlotKey(type) {
        return type + '-slot-' + Date.now() + '-' + (_poolSlotSeed++);
    }

    /** 统一构造带槽位类型的 ref 对象。 */
    function makePoolRef(imageId, slotType, label) {
        const type = SLOT_TYPES.indexOf(slotType) >= 0 ? slotType : 'ref';
        const nextCode = 'REF_' + String(poolRefs().length + 1).padStart(2, '0');
        return {
            id: Number(imageId),
            code: nextCode,
            category: poolSlotCategory(type),
            slotType: type,
            label: label || '',
            selected: true,
        };
    }

    /**
     * 调后端。
     *
     * HTTP 错误**不抛** —— 抛出去的话整个 promise 链断掉，画布就停在
     * 「什么都没渲染」的状态。这里把错误收进返回值里，由调用方决定
     * 怎么提示。
     */
    function api(path, options) {
        return fetch(path, options).then((res) => {
            return res.json().catch(() => null).then((data) => {
                if (!res.ok) {
                    const detail = data && (data.detail || data.error);
                    const err = new Error(detail || ('HTTP ' + res.status));
                    err.status = res.status;
                    err.data = data;
                    throw err;
                }
                return data;
            });
        });
    }

    /**
     * 提示条。
     *
     * 注意 ``window.showToast(msg, copyText)`` 的第二个参数是**复制框
     * 的内容**，不是样式 kind —— 传 'error' 会在提示里塞一个空文本框。
     * 所以 kind 只能交给 ``MagpieApiConfig.showToast``，而 gallery 的
     * showToast 只传 message。
     */
    function toast(message, kind) {
        if (window.MagpieApiConfig
                && typeof window.MagpieApiConfig.showToast === 'function') {
            window.MagpieApiConfig.showToast(message, kind);
            return;
        }
        if (typeof window.showToast === 'function') {
            window.showToast(message);
        }
    }

    /* ── 模型选项（与输入栏同源） ─────────────────────────────── */
    /* ── 模型选项（与输入栏同源）────────────────────────────────── */

    /**
     * 画布能用的图片模型 —— 读的是**输入栏同一份**目录
     * （``MagpieApiConfig.getModelOptions``），所以两边列出来的
     * 型号、厂商分组、缺密钥标记全都一样。
     */
    function modelOptions() {
        const config = window.MagpieApiConfig;
        if (!config || typeof config.getModelOptions !== 'function') return [];
        return config.getModelOptions()
            .filter((opt) => opt.capability === 'image' || !opt.capability);
    }

    function defaultModel() {
        const options = modelOptions();
        // 用户**当前选中的**模型优先 —— 他在输入栏选了什么，批量
        // 画布就该用什么，不要偷偷换成列表里的第一个。
        const active = window.MagpieApiConfig
            && typeof window.MagpieApiConfig.getActiveModel === 'function'
            ? window.MagpieApiConfig.getActiveModel() : '';
        if (active && options.some((opt) => opt.value === active)) {
            return active;
        }
        // 输入栏**记住**的那个（每个生成类型一个）—— 画布跟着它走。
        const store = window.MagpieModelSelection;
        if (store && typeof store.get === 'function') {
            const remembered = store.get('image');
            if (remembered && remembered.modelId
                && options.some((opt) => opt.value === remembered.modelId)) {
                return remembered.modelId;
            }
        }
        if (options.length) return options[0].value;
        return active || '';
    }

    /** 当前画布用的模型。 */
    function currentModel() {
        const params = State.params || {};
        return params.model || defaultModel();
    }

    /**
     * 画布的参数表 —— 和输入栏的 ``STATE.params`` 同一个形状：
     * 「参数 id → 值」。
     *
     * ``model`` / ``count`` 也在这张表里，但它们不是「生成参数」，
     * 只是恰好同名的两个键 —— 参数 id 里没有这两个名字，不会撞。
     */
    function paramValues() {
        return State.params || {};
    }

    /** 该供应商配好了吗（地址 + Key 都在）—— 和输入栏同一把尺。 */
    function modelReady() {
        const config = window.MagpieApiConfig;
        if (!config || typeof config.isModelReady !== 'function') return true;
        const model = currentModel();
        if (!model) return false;
        try {
            return !!config.isModelReady(model);
        } catch (err) {
            return true;
        }
    }

    /** 该模型支持的参数（比例 / 分辨率 / 画质 / 种子 …）。 */
    function modelParams(model) {
        const picker = window.MagpieGenerationPicker;
        if (!picker) return [];
        return picker.compatibleParams(model || currentModel()) || [];
    }

    /** 参数 id 列表 —— 用来判断某个键是不是「生成参数」。 */
    function modelParamIds(model) {
        return modelParams(model).map((param) => param.id);
    }

    /**
     * 这个模型**记住的**参数 —— 跟输入栏读的是同一份
     * （``MagpieModelSelection`` 的 scoped preferences）。
     */
    function rememberedParams(model) {
        const store = window.MagpieModelSelection;
        if (!store || typeof store.getScopedParams !== 'function') return {};
        const scoped = store.getScopedParams('image', model) || {};
        const values = {};
        Object.keys(scoped).forEach((key) => {
            if (typeof scoped[key] === 'string') values[key] = scoped[key];
        });
        return values;
    }

    /** 把画布的参数写回那份共享的记忆里。 */
    function rememberParams(model) {
        const store = window.MagpieModelSelection;
        if (!store || typeof store.setScopedParams !== 'function') return;
        const ids = modelParamIds(model);
        const values = {};
        ids.forEach((id) => {
            const value = (State.params || {})[id];
            if (typeof value === 'string' && value !== '') values[id] = value;
        });
        try {
            store.setScopedParams('image', model, values);
        } catch (_err) { /* 存储不可用 —— 尽力而为 */ }
    }

    /**
     * 换模型时重算参数表。
     *
     * 参数是**模型专属**的 —— 一个型号支持的宽高比，另一个未必支持。
     * 所以换模型要把上一个型号留下的参数清掉，再装上这个型号
     * 记住的 / 默认的那些。
     *
     * ``reset`` 只在**真的换了型号**时为 true：画布自己存下来的参数
     * 是这个型号的默认值，不该被本地的记忆覆盖掉。
     */
    function applyModelParams(model, reset) {
        const params = State.params || (State.params = {});
        const ids = modelParamIds(model);
        // 剪枝：不属于当前模型的参数键一律丢掉。
        //
        // 「不属于」= 不在当前模型的参数 id 列表里，也不是 model/count。
        //
        // 为什么两种情况都要剪：画布的参数是**持久化**的，换过一次型号
        // 之后，上一个型号留下的键还赖在 params 里（GPT Image 家族用
        // ``resolution`` 当档位键，Gemini 家族用 ``quality``）。留着它
        // 不只是脏 —— 档位解析里 ``resolution`` 的优先级比 ``quality``
        // 高，一个过期的 ``resolution=1k`` 会把用户选的 2K 整个盖掉，
        // 于是「无论选几 K 都出 1K」。
        //
        // 剪枝**必须**用 ``modelParamIds(model)``（走 picker）—— 它会
        // 剥掉 ``provider::`` 前缀再查参数表；直接用
        // ``MagpieModelConfig.getCompatibleParams`` 认不出带前缀的型号，
        // 会把所有参数都当成「不支持」而剪光。
        const allowed = ids.concat(['model', 'count']);
        if (ids.length) {
            // 只有**真的拿到了**这个型号的参数表才剪 —— 参数表还没
            // 加载好（picker 缺席）时 ``ids`` 是空的，这时候剪等于把
            // 画布的参数全删光。
            Object.keys(params).forEach((key) => {
                if (allowed.indexOf(key) < 0) delete params[key];
            });
        }
        if (reset) {
            const remembered = rememberedParams(model);
            ids.forEach((id) => {
                if (remembered[id] !== undefined) params[id] = remembered[id];
            });
        }
        const picker = window.MagpieGenerationPicker;
        // 优先级：画布上已有的值 > 这个型号**记住的**那一份（和输入栏
        // 共用同一份记忆）> 参数自己的默认值。
        // 输入栏里调好的比例，画布新建卡片时跟着走。
        if (!reset) {
            const remembered = rememberedParams(model);
            ids.forEach((id) => {
                if (params[id] === undefined && remembered[id] !== undefined) {
                    params[id] = remembered[id];
                }
            });
        }
        if (picker) {
            const defaults = picker.paramDefaults(modelParams(model));
            Object.keys(defaults).forEach((key) => {
                if (params[key] === undefined) params[key] = defaults[key];
            });
        }
    }

    /** 补齐这个模型还缺的参数默认值（不覆盖已有的选择）。 */
    function ensureParamDefaults() {
        const params = State.params || (State.params = {});
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;
        const model = currentModel();
        // 缺的值先问「这个型号记住的那份」，再问参数自己的默认值。
        const ids = modelParamIds(model);
        const remembered = rememberedParams(model);
        ids.forEach((id) => {
            if (params[id] === undefined && remembered[id] !== undefined) {
                params[id] = remembered[id];
            }
        });
        const defaults = picker.paramDefaults(modelParams(model));
        Object.keys(defaults).forEach((key) => {
            if (params[key] === undefined) params[key] = defaults[key];
        });
    }

    /**
     * 新卡片（和助手分发的卡片）的参数初值。
     *
     * **这里存的是「卡片自己的 overrides」，不是快照。**
     *
     * 以前建卡时把顶部参数整套复制一份进 ``params`` —— 于是卡片
     * 永远停在建卡那一刻的设置：用户在顶部换了型号或比例，卡片还是
     * 老的（连渠道都可能不一样），两张地方显示的模型对不上。
     *
     * 现在规则很简单：
     *
     *   - 没显式指定的值 → **继承**顶部的生成参数；
     *   - 显式指定的值（助手分发的卡片带了自己的参数）→ 记进
     *     ``overrides``，这张卡一直用自己那套。
     */
    function newCardOverrides(extra) {
        const model = currentModel();
        const values = {};
        const ids = modelParamIds(model);
        const stored = Object.assign({}, extra || {});
        ids.forEach((id) => {
            if (stored[id] !== undefined) values[id] = stored[id];
        });
        values.count = Number(stored.count !== undefined
            ? stored.count : (State.params || {}).count || 1);
        return values;
    }

    /**
     * 卡片真正拿去生成的模型。
     *
     * 规则和参数一样 —— **顶部默认值 < 卡片 overrides**：
     *
     *   - 用户在顶部生成参数栏选了型号 → 所有卡片都用它；
     *   - 用户在**某一张卡上**单独选了型号 → 只有那一张用它自己的。
     *
     * **渠道前缀必须整份换掉** —— 卡片存的可能是
     * ``provider-xxx::gpt-image-2``，顶部现在是 ``default::gpt-image-2``。
     * 两者不是同一个供应商，只取型号名会让这张卡拿另一个 Key 去请求，
     * 于是「看起来型号一样，出来的图却不一样」。
     */
    function cardModel(card) {
        const overrides = (card && card.overrides) || {};
        if (overrides.model) return overrides.model;
        const canvasModel = (State.params || {}).model;
        if (canvasModel) return canvasModel;
        return (card && card.model) || currentModel();
    }

    /**
     * 卡片真正拿去生成的参数。
     *
     * 合并顺序（和后端 ``batch_canvas.merge_card_params`` **逐字一致**）：
     *
     *   1. 卡片存的完整参数 —— 老卡片的历史值，最低优先级；
     *   2. 顶部生成参数条的值 —— **覆盖**它；
     *   3. 卡片自己 overrides 里用户显式改过的值 —— 优先级最高。
     *
     * 所以「这张卡没被单独改过」时，它**完全跟着顶部走** —— 顶部
     * 换了型号或比例，所有没被单独改过的卡片都跟着换。这就是
     * 「卡片和顶部的生成参数统一」。
     *
     * 然后按**卡片自己的型号**补齐默认值（一个型号没有的参数留着
     * 也白留着）。
     */
    function cardParams(card) {
        const model = cardModel(card);
        const values = {};
        const canvasParams = State.params || {};
        const overrides = (card && card.overrides) || {};
        const stored = (card && card.params) || {};

        // 1) 卡片存的历史值 —— 最低优先级。
        Object.keys(stored).forEach((key) => {
            if (key === 'model' || key === 'count') return;
            values[key] = stored[key];
        });
        // 2) 顶部的默认值 —— **覆盖**卡片存的历史值。
        Object.keys(canvasParams).forEach((key) => {
            if (key === 'model' || key === 'count') return;
            values[key] = canvasParams[key];
        });
        // 3) 用户在这张卡上显式改过的 —— 优先级最高。
        Object.keys(overrides).forEach((key) => {
            if (key === 'model') return;
            values[key] = overrides[key];
        });

        // 按卡片自己的型号补齐默认值。
        const picker = window.MagpieGenerationPicker;
        if (picker) {
            const defaults = picker.paramDefaults(modelParams(model));
            Object.keys(defaults).forEach((key) => {
                if (values[key] === undefined) values[key] = defaults[key];
            });
        }
        // 数量：卡片显式改过就用它的，否则跟顶部。
        //
        // 兜底跟后端 ``merge_card_params`` 一致 —— 顶部没设过数量时
        // 用卡片自己存的那个。两边算出来的数量必须一样，否则用户
        // 看到「1 个」而实际发出去 3 个。
        const storedCount = stored.count !== undefined ? stored.count : undefined;
        values.count = overrides.count !== undefined
            ? Number(overrides.count) || 1
            : ((State.params || {}).count !== undefined
                ? Number((State.params || {}).count) || 1
                : (storedCount !== undefined ? Number(storedCount) || 1 : 1));
        return values;
    }

    /**
     * 卡片**自己的**参数选择器上下文（模型 / 参数 / 数量）。
     *
     * 走的是共享选择器（``generation-picker.js``）—— 和顶部生成参数栏
     * **同一段代码、同一套样式、同样的判断**，只是数据源是这张卡。
     */
    function cardPickerCtx(card) {
        const cardId = card.id;
        return {
            type: 'image',
            model: () => cardModel(card),
            options: () => modelOptions(),
            params: () => cardParams(card),
            count: () => Number(cardParams(card).count || 1),
            advancedOpen: () => !!(card.overrides || {}).advancedOpen,
            ready: () => {
                const config = window.MagpieApiConfig;
                if (!config || typeof config.isModelReady !== 'function') return true;
                try {
                    return !!config.isModelReady(cardModel(card));
                } catch (err) {
                    return true;
                }
            },
            ensureDefaults: () => ensureCardDefaults(card),
            setParam: (paramId, value) => {
                const overrides = Object.assign({}, card.overrides || {});
                overrides[paramId] = value;
                saveCardOverrides(cardId, overrides);
            },
            clearParam: (paramId) => {
                const overrides = Object.assign({}, card.overrides || {});
                delete overrides[paramId];
                saveCardOverrides(cardId, overrides);
            },
            setCount: (count) => {
                const overrides = Object.assign({}, card.overrides || {});
                overrides.count = count;
                saveCardOverrides(cardId, overrides);
            },
            setAdvancedOpen: (open) => {
                const overrides = Object.assign({}, card.overrides || {});
                overrides.advancedOpen = open;
                saveCardOverrides(cardId, overrides);
            },
            onModel: (value) => {
                const overrides = Object.assign({}, card.overrides || {});
                overrides.model = value;
                saveCardOverrides(cardId, overrides);
            },
            onRerender: () => render(),
        };
    }

    /** 卡片缺的那些参数默认值 —— 按**它自己的型号**补齐。 */
    function ensureCardDefaults(card) {
        const model = cardModel(card);
        const values = cardParams(card);
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;
        const defaults = picker.paramDefaults(modelParams(model));
        const overrides = Object.assign({}, card.overrides || {});
        let changed = false;
        Object.keys(defaults).forEach((key) => {
            if (values[key] === undefined && overrides[key] === undefined) {
                overrides[key] = defaults[key];
                changed = true;
            }
        });
        if (changed) saveCardOverrides(card.id, overrides);
    }

    /**
     * 把卡片上的 overrides 存回服务端。
     *
     * 存的是**合并**而不是整体替换 —— 只改一个下拉框时不必把整套
     * 再发一遍，漏发的字段也不会被抹掉。
     */
    function saveCardOverrides(cardId, overrides) {
        const card = findCard(cardId);
        if (card) card.overrides = Object.assign({}, card.overrides || {}, overrides);
        // 卡片当前的完整参数也跟着更新 —— 后端生成时用它兜底。
        const params = card ? cardParams(card) : {};
        api('/api/batch/cards/' + encodeURIComponent(cardId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                overrides: Object.assign({}, card ? card.overrides : {}, overrides),
                params: params,
            }),
        }).then(() => {
            if (card && card._pendingSave
                && card._pendingSave.type === 'overrides') {
                card._pendingSave = null;
                card._unsaved = false;
            }
        }).catch((err) => {
            console.warn('[magpie] 卡片参数保存失败', err);
            if (card) {
                card._unsaved = true;
                card._pendingSave = {
                    type: 'overrides',
                    overrides: Object.assign({}, overrides),
                };
            }
            toast('参数没能存住（未保存，可点卡片上的重试保存）', 'error');
            render();
        });
        if (card) card._pendingSave = {
            type: 'overrides',
            overrides: Object.assign({}, overrides),
        };
        render();
    }

    /** 重试一次没存住的卡片编辑（提示词 / 参数）。 */
    function retryCardSave(cardId) {
        const card = findCard(cardId);
        const pending = card && card._pendingSave;
        if (!pending) return Promise.resolve(null);
        let req;
        if (pending.type === 'prompt') {
            req = api('/api/batch/cards/' + encodeURIComponent(cardId), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt: pending.prompt, detached: true }),
            });
        } else if (pending.type === 'overrides') {
            req = api('/api/batch/cards/' + encodeURIComponent(cardId), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    overrides: pending.overrides,
                    params: cardParams(card),
                }),
            });
        } else {
            return Promise.resolve(null);
        }
        return req.then(() => {
            card._pendingSave = null;
            card._unsaved = false;
            toast('已保存');
            render();
        }).catch((err) => {
            toast((err && err.message) || '重试保存失败', 'error');
            render();
        });
    }

    /** 生成被重复保护拒绝的卡片 —— 逐卡标记，不只报总数。 */
    function markDuplicateRejected(rejected) {
        if (!State.duplicateRejected) State.duplicateRejected = new Set();
        (rejected || []).forEach((item) => {
            const id = item && (item.cardId || item.id);
            if (id) State.duplicateRejected.add(id);
        });
    }

    /**
     * 从参数表里读出宽高比。
     *
     * 不同型号用不同的键（``size`` / ``ratio`` / ``mj_ar`` …），值的
     * 写法也不同（``1:1`` / ``1x1`` / ``1024x1024``）—— 卡片头上的
     * 尺寸标签要认得出来。
     */
    function ratioOf(params) {
        if (!params) return '';
        const candidates = ['size', 'ratio', 'aspect_ratio', 'mj_ar'];
        for (let i = 0; i < candidates.length; i += 1) {
            const raw = params[candidates[i]];
            if (!raw) continue;
            const text = String(raw).trim().toLowerCase();
            const hit = text.match(/^(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)$/);
            if (!hit) continue;
            const width = parseFloat(hit[1]);
            const height = parseFloat(hit[2]);
            if (!width || !height) continue;
            // 像素尺寸（1024x1024）先约成分数。
            if (width >= 64 && height >= 64) {
                const divisor = gcd(Math.round(width), Math.round(height));
                if (divisor > 1) {
                    return (Math.round(width) / divisor) + ':' +
                        (Math.round(height) / divisor);
                }
            }
            return width + ':' + height;
        }
        return '';
    }

    function gcd(a, b) {
        let x = a;
        let y = b;
        while (y) {
            const t = y;
            y = x % y;
            x = t;
        }
        return x || 1;
    }

    /* ── 全局生成参数的落库 ─────────────────────────────── */
    /* ── 全局生成参数的落库 ────────────────────────────────────── */

    /**
     * 把画布级的生成参数存到服务端。
     *
     * 「全局参数 + 单卡可改」：这里存的是**默认值**。卡片自己的
     * 参数还在卡片上 —— 用户改了某一张卡片，只影响那一张。
     *
     * 失败**不打断界面** —— 参数已经在本地 State 里生效了（用户
     * 看到的就是他选的），只是没存住。这时候提示一句就够了，不能
     * 把下拉框弹回去 —— 那比没存更烦人。
     */
    function saveParams() {
        if (!State.canvasId) {
            // 还没有画布 —— 先建一个，参数才有地方放。
            return ensureCanvas()
                .then(() => saveParams());
        }
        const target = String(State.canvasId);
        return api('/api/batch/canvases/' + encodeURIComponent(target)
            + '/params', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(State.params),
        }).then((data) => {
            // 切走画布后迟到的回包不得把旧参数并进新画布。
            if (String(State.canvasId || '') !== target) return;
            if (data && data.canvas && data.canvas.params) {
                State.params = Object.assign({}, State.params,
                    data.canvas.params);
            }
        }).catch((err) => {
            console.warn('[magpie] 画布参数保存失败', err);
            if (String(State.canvasId || '') === target) {
                toast('参数没能存住', 'error');
            }
        });
    }

    });

/* ═══════════════════════════════════════════════════════════════════
   画布文本生成 · 持续对话（复用图库助手 chat_sessions 会话）

   每块画布在 ``batch_canvases.chat_session_id`` 上绑定一条
   ``agent_name='batch-canvas'`` 的会话。发消息走
   ``POST /api/chat/sessions/{sid}/messages``，流式走
   ``MagpieChatStream.createChatStream``（seq 去重、精确续传、
   ``turn.persisted`` 权威定稿）；服务端在回合结束后把 JSON 裂变
   落卡并发出 ``canvas.cards`` 事件，前端据此刷新画布卡片。
   ═══════════════════════════════════════════════════════════════════ */
window.MagpieBatchCanvasParts.push(
    function (window) {

    function uuid() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            return window.crypto.randomUUID();
        }
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = Math.random() * 16 | 0;
            return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
    }

    /** 从 GET /api/chat/sessions/{sid} 的历史回填对话气泡。 */
    function skillMessagesFromSession(data) {
        const raw = (data && data.messages) || [];
        return raw.filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
            .map((m) => ({
                role: m.role,
                text: m.text || '',
                reasoning: m.reasoning || '',
                status: m.status || 'completed',
                error: m.error || '',
                turnId: m.turnId || '',
            }));
    }

    /** 把会话历史整理成当前轮次的流状态。 */
    function syncSkillTurnFromMessages() {
        const list = State.skillMessages || [];
        let last = null;
        for (let i = list.length - 1; i >= 0; i -= 1) {
            if (list[i].role === 'assistant') { last = list[i]; break; }
        }
        State.skillTurnId = (last && last.turnId) || '';
        State.skillBusy = !!last && (last.status === 'generating'
            || last.status === 'running');
        // 只有轮次还跑着才继承它的思考 —— 已结束轮次的 reasoning 留在
        // 气泡里（「思考过程」折叠区），不能灌进本轮状态冒充新一轮。
        State.skillThinking = State.skillBusy
            ? ((last && last.reasoning) || '') : '';
        State.skillPreview = '';
        State.skillError = (last && last.error) || '';
    }

    /** 思考耗时秒表 —— 运行中每秒重画一次，结束后冻结总耗时。 */
    function startSkillTimer() {
        stopSkillTimer();
        State.skillStartedAt = Date.now();
        State.skillElapsedMs = 0;
        State._skillTimer = globalThis.setInterval(() => {
            if (!State.skillBusy) { stopSkillTimer(); return; }
            scheduleRender(['prompt']);
        }, 1000);
    }

    function finishSkillTimer() {
        if (State.skillStartedAt) {
            State.skillElapsedMs = Math.max(0, Date.now() - State.skillStartedAt);
        }
        State.skillStartedAt = 0;
        stopSkillTimer();
    }

    function stopSkillTimer() {
        if (State._skillTimer) {
            globalThis.clearInterval(State._skillTimer);
            State._skillTimer = null;
        }
    }

    /** 断开旧流，绑定画布会话并回填历史。 */
    /**
     * 切画布 / 刷新页面后绑定会话：
     *   1. GET /api/chat/sessions/{sid} 恢复数据库里的完整对话历史
     *      （chat 事件缓冲装不下长会话时，这是权威来源）；
     *   2. 接上 chat SSE，缓冲里若有正在跑的轮次则就地续上。
     */
    function bindSkillSession(canvas) {
        const sid = (canvas && canvas.chatSessionId) || '';
        if (State.skillStream && typeof State.skillStream.disconnect === 'function') {
            State.skillStream.disconnect();
        }
        State.skillStream = null;
        State.skillSessionId = sid;
        State.skillMessages = [];
        State.skillTurnId = '';
        State.skillThinking = '';
        State.skillPreview = '';
        State.skillError = '';
        State.skillBusy = false;
        stopSkillTimer();
        State.skillStartedAt = 0;
        State.skillElapsedMs = 0;
        if (!sid || !window.MagpieChatStream) {
            scheduleRender(['prompt']);
            return Promise.resolve(null);
        }
        return api('/api/chat/sessions/' + encodeURIComponent(sid))
            .then((data) => {
                if (String(State.canvasId || '') !== String(
                        (canvas && canvas.id) || '')) return null;
                State.skillMessages = skillMessagesFromSession(data);
                syncSkillTurnFromMessages();
                connectSkillStream(sid);
                scheduleRender(['prompt']);
                return data;
            })
            .catch(() => {
                connectSkillStream(sid);
                scheduleRender(['prompt']);
                return null;
            });
    }

    /** 建 / 取画布会话并接上 SSE 流。 */
    function ensureSkillSession(newSession) {
        if (!State.canvasId) return ensureCanvas().then(() =>
            ensureSkillSession(newSession));
        return api('/api/batch/canvases/' +
            encodeURIComponent(State.canvasId) + '/text-session', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(newSession ? { new: true } : {}),
            }).then((data) => {
                const sid = data && data.sessionId;
                if (!sid) throw new Error('未能创建画布对话会话');
                if (newSession) {
                    State.skillSessionId = sid;
                    State.skillMessages = [];
                    State.skillTurnId = '';
                    State.skillThinking = '';
                    State.skillPreview = '';
                    State.skillError = '';
                    State.skillBusy = false;
                    stopSkillTimer();
                    State.skillStartedAt = 0;
                    State.skillElapsedMs = 0;
                } else if (sid !== State.skillSessionId) {
                    State.skillSessionId = sid;
                }
                connectSkillStream(sid);
                if (newSession) loadSkillHistory();
                return sid;
            });
    }

    /** 订阅 chat SSE —— 由 createChatStream 处理 seq 去重与精确续传。 */
    function connectSkillStream(sid) {
        if (!window.MagpieChatStream) return null;
        if (State.skillStream
                && State.skillStream.state.sessionId === sid) {
            return State.skillStream;
        }
        if (State.skillStream && typeof State.skillStream.disconnect === 'function') {
            State.skillStream.disconnect();
        }
        const stream = window.MagpieChatStream.createChatStream({
            onEvent: skillOnStreamEvent,
            onUpdate: paintSkillStream,
        });
        State.skillStream = stream;
        stream.connect(sid);
        return stream;
    }

    /** 非 chat 的标准事件（如 canvas.cards）也交给归约器推进 seq。 */
    function skillOnStreamEvent(event) {
        const stream = State.skillStream;
        if (stream) stream.applyEvent(event);
        const data = event && event.data ? event.data : {};
        if (event && event.type === 'canvas.cards') {
            loadCanvas(State.canvasId).then(() => scheduleRender());
            if (data.empty) {
                appendSystemBubble('本轮没有产出卡片，换个要求再试');
            }
        }
    }

    function appendSystemBubble(text) {
        const list = State.skillMessages || (State.skillMessages = []);
        const last = list[list.length - 1];
        if (last && last.role === 'system' && last.text === text) return;
        list.push({ role: 'system', text: text, status: 'done' });
        paintSkillStream();
    }

    /** 用 chat-stream 的轮次状态刷新对话流最后一条助手消息。 */
    function paintSkillStream() {
        const stream = State.skillStream;
        const turnId = (stream && stream.state.activeTurnId) || State.skillTurnId;
        const turn = stream && stream.getTurn ? stream.getTurn(turnId) : null;
        if (turn) {
            State.skillThinking = turn.reasoning || '';
            State.skillPreview = turn.text || '';
            State.skillError = turn.error || '';
            State.skillBusy = turn.status === 'running';
            const entry = (State.skillMessages || []).find((m) =>
                m.role === 'assistant' && m.turnId === turnId);
            if (entry) {
                entry.reasoning = State.skillThinking;
                entry.text = State.skillPreview;
                entry.status = turn.status === 'error' ? 'error'
                    : (State.skillBusy ? 'generating' : 'completed');
                entry.error = State.skillError;
            }
        }
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const thread = host.querySelector('#bcSkillThread');
        if (!thread) {
            scheduleRender(['prompt']);
            return;
        }
        // 对话流就地重画 —— 不碰输入栏 textarea，光标和草稿都不受影响。
        const html = renderSkillThread();
        if (thread.outerHTML !== html) thread.outerHTML = html;
        const scroller = host.querySelector('#bcSkillThread');
        if (scroller) scroller.scrollTop = scroller.scrollHeight;

                // 流式状态只画对话流本身（含运行中的生成过程面板），
        // 输入栏原样不动，光标和草稿不受影响。
    }

    /** 图池里的每张图按 chat /messages 的 library 形状发送。 */
    function skillPoolImages() {
        normalizePoolSlotTypes();
        const images = [];
        const main = mainImageId();
        if (main) images.push({ kind: 'library', id: Number(main) });
        poolRefs().forEach((ref) => {
            if (!ref || !ref.id) return;
            const id = Number(ref.id);
            if (main && id === Number(main)) return;
            images.push({ kind: 'library', id: id });
        });
        return images;
    }

    /**
     * 发送一条追问（首轮即「生成并裂变」）。
     *
     * 不再弹「追加 / 替换」选择框 —— 画布上有常驻开关，默认追加。
     */
    function skillGenerate(button) {
        if (State.skillBusy) return;
        const text = String(State.skillInput || '').trim();
        if (!text) {
            toast('填写文字需求，或从「我的指令」挑一条', 'error');
            return;
        }
        const canvasId = State.canvasId;
        if (!canvasId) {
            toast('画布还没准备好，稍后再试', 'error');
            return;
        }
        State.skillInput = '';
        State.skillBusy = true;
        State.skillThinking = '';
        State.skillPreview = '';
        State.skillError = '';
        State.skillThinkingOpen = true;
        startSkillTimer();
        closeSkillMenu();
        if (button) button.disabled = true;
        const submissionId = uuid();
        const mode = State.skillMode === 'append' ? 'append' : 'replace';
        State.skillMessages = (State.skillMessages || []).concat([
            { role: 'user', text: text, status: 'completed' },
            { role: 'assistant', text: '', reasoning: '',
              status: 'generating', turnId: '' },
        ]);
        scheduleRender(['prompt']);

        ensureSkillSession(false)
            .then((sid) => api(
                '/api/chat/sessions/' + encodeURIComponent(sid) + '/messages', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        text: text,
                        images: skillPoolImages(),
                        skills: [],
                        mode: mode,
                        submissionId: submissionId,
                        agentName: 'batch-canvas',
                    }),
                }))
            .then((data) => {
                if (!data) throw new Error('发送失败');
                if (data.duplicate) {
                    // 幂等命中 —— 历史里已经有这条，直接回填即可。
                    return bindSkillSession({ id: canvasId });
                }
                const turnId = data.turnId || '';
                State.skillTurnId = turnId;
                const assistant = State.skillMessages.find((m) =>
                    m.role === 'assistant' && !m.turnId);
                if (assistant) assistant.turnId = turnId;
                if (State.skillStream && turnId) {
                    State.skillStream.setActiveTurn(turnId);
                }
                paintSkillStream();
                return null;
            })
            .catch((err) => {
                State.skillBusy = false;
                finishSkillTimer();
                State.skillError = (err && err.message) || '发送失败';
                const last = State.skillMessages[State.skillMessages.length - 1];
                if (last && last.role === 'assistant') {
                    last.status = 'error';
                    last.error = State.skillError;
                } else {
                    State.skillMessages.push({
                        role: 'system', text: State.skillError, status: 'error',
                    });
                }
                toast(State.skillError, 'error');
                paintSkillStream();
                scheduleRender(['prompt']);
            });
    }

    /** 停止生成 —— 走 chat 的 /stop，不断 SSE 连接。 */
    function stopSkillGenerate() {
        const sid = State.skillSessionId;
        if (sid) {
            api('/api/chat/sessions/' + encodeURIComponent(sid) + '/stop', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            }).catch(() => {});
        }
        State.skillBusy = false;
        finishSkillTimer();
        paintSkillStream();
        scheduleRender(['prompt']);
    }

    /** 新建对话 —— 旧会话保留在图库助手历史里，可随时打开续聊。
     *
     * 当前对话还是空的（没有用户/助手消息）时点了不新建 ——
     * 否则每点一下就往图库助手历史里多塞一条空会话。已打的草稿
     * 留着不动，等用户发第一条消息后再点新建才有意义。 */
    function newSkillChat() {
        if (State.skillBusy) return;
        const hasTurn = (State.skillMessages || []).some((m) =>
            m && (m.role === 'user' || m.role === 'assistant'));
        if (!hasTurn) return;
        ensureSkillSession(true)
            .then(() => {
                toast('已新建画布对话');
                return loadSkillHistory();
            })
            .then(() => scheduleRender(['prompt']))
            .catch((err) => toast((err && err.message) || '新建对话失败', 'error'));
    }

    });
