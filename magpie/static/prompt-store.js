/**
 * MagpiePromptStore — 历史提示词 / 我的收藏 storage.
 *
 * 提示词存在图库的 library.db 里（和图片、对话记录一样），所以：
 *   - 读   —— 同步读内存缓存，调用方零改动；
 *   - 写   —— 异步（先改缓存再 POST，失败回滚）；
 *   - 兜底 —— 服务端不可用时退回 localStorage。
 *
 * The server is the source of truth: the prompts live in the gallery's
 * ``library.db``, next to the pictures and the chat history. The browser
 * keeps a copy in localStorage only as a fallback for when the API is
 * unreachable.
 */

(function (window) {
    'use strict';

    const STORAGE_KEY = 'magpie.prompts.records.v1';   // 离线兜底
    const MIGRATED_KEY = 'magpie.prompts.migrated.v2'; // localStorage → 服务端
    const LEGACY_HISTORY_KEY = 'magpie.aib.history';
    const LEGACY_PINNED_KEY = 'magpie.aib.pinned';

    const CATEGORIES = ['image', 'video', 'audio', 'text', 'agent', 'instruction'];

    const CATEGORY_LABELS = {
        image: '图片',
        video: '视频',
        audio: '音频',
        text: '文本',
        agent: 'Agent',
        instruction: '指令',
        'ppt-common': 'PPT公共',
        'ppt-slide': 'PPT页面',
    };

    /** 内存缓存。同步读都走它。 */
    let CACHE = [];

    /* ── 实时同步（服务端 → 浏览器）──────────────────────────────── */

    /** 服务端的变更流（``EventSource``）—— 只有一条。 */
    let streamSource = null;

    /** 变更流的状态：``'connecting'`` / ``'open'`` / ``'error'``。 */
    let streamState = 'connecting';

    /* ── 变更广播 ───────────────────────────────────────────────────── */

    /**
     * The event the store broadcasts whenever its data changes.
     *
     * The store owns the prompts, but the UI that *shows* them lives in
     * other files (the composer's 我的提示词 popover, the 我的提示词
     * window). Without a signal they would keep showing a stale list
     * until the page was reloaded — the user had to refresh the gallery
     * to see a prompt they had just sent or edited.
     *
     * Every write ends in a broadcast, so whoever shows the list can
     * repaint itself the moment the write lands.
     */
    const CHANGE_EVENT = 'magpie:prompts-changed';

    /** The listeners registered through `onChange()`. */
    const listeners = [];

    /**
     * Tell everyone that the data changed.
     *
     * The listeners are called first (they can rely on the cache being
     * up to date), then the DOM event is dispatched — so a component that
     * only listens to the DOM event still sees the same state.
     */
    function emit(reason, detail) {
        const payload = {
            reason: reason || 'change',
            detail: detail || null,
            records: all(),
        };
        // A broken listener must not take the store down with it.
        listeners.slice().forEach((listener) => {
            try { listener(payload); } catch (_err) { /* ignore */ }
        });
        try {
            window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: payload }));
        } catch (_err) { /* CustomEvent unavailable — the listeners above ran */ }
    }

    /**
     * Subscribe to the change events.
     *
     * @param {function} listener called with `{reason, detail, records}`
     * @returns {function} unsubscribe
     */
    function onChange(listener) {
        if (typeof listener !== 'function') return function () {};
        listeners.push(listener);
        return function () {
            const index = listeners.indexOf(listener);
            if (index >= 0) listeners.splice(index, 1);
        };
    }

    /* ── HTTP ─────────────────────────────────────────────────────── */

    async function api(path, options) {
        const response = await fetch(path, options);
        let payload = null;
        try { payload = await response.json(); } catch (_err) { payload = null; }
        if (!response.ok) {
            const detail = (payload && (payload.error || payload.detail))
                || ('request failed (' + response.status + ')');
            const error = new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
            error.status = response.status;
            throw error;
        }
        return payload;
    }

    /** Is this a "the record is not there" error? */
    function isNotFound(err) {
        return !!(err && err.status === 404);
    }

    function json(path, method, body) {
        return api(path, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {}),
        });
    }

    //: 主列表一次取多少条。取满说明可能被截断，才需要补拉收藏。
    const CATALOG_LIMIT = 500;

    /**
     * 拉取提示词全量视图：主列表（必要时补上收藏列表）。
     *
     * 主列表按时间倒序截 500 条。库里历史提示词很多时，一条更新过的
     * 老收藏会因为 created_at 没变而落到 500 条之外 —— 保存成功、
     * 数据库里有，工作区「提示词」面板却看不见。收藏数量远小于历史
     * 提示词，单独再取一次收藏并合并，就能保证已保存的方案都在。
     *
     * 只有**真的取满 500 条**（可能被截断）时才发第二次请求：
     * 库还没那么大时，一次请求就是完整清单。
     */
    async function fetchPromptCatalog() {
        const allResult = await api('/api/prompts?limit=' + CATALOG_LIMIT);
        const all = (allResult && allResult.prompts) || [];
        const merged = new Map();
        all.forEach((record) => {
            if (record && record.id) merged.set(record.id, record);
        });
        if (all.length >= CATALOG_LIMIT) {
            const favoriteResult = await api('/api/prompts?favorite=1&limit=' + CATALOG_LIMIT);
            ((favoriteResult && favoriteResult.prompts) || []).forEach((record) => {
                if (record && record.id) merged.set(record.id, record);
            });
        }
        return Array.from(merged.values());
    }

    /* ── localStorage 兜底 ────────────────────────────────────────── */

    function readOffline() {
        try {
            const raw = window.localStorage.getItem(STORAGE_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            return Array.isArray(parsed) ? parsed : [];
        } catch (_err) {
            return [];
        }
    }

    function writeOffline(records) {
        try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
        } catch (_err) { /* quota — best effort */ }
        return records;
    }

    const POOL_SLOT_TYPES = ['fourView', 'person', 'mood', 'sellingPoint'];

    function normalizePoolImages(record) {
        const raw = record && record.poolImages;
        if (Array.isArray(raw)) {
            const out = [];
            raw.forEach((item) => {
                if (!item) return;
                const imageId = Number(item.imageId);
                if (!imageId || !(imageId > 0)) return;
                if (POOL_SLOT_TYPES.indexOf(item.slotType) < 0) return;
                out.push({ imageId: imageId, slotType: item.slotType });
            });
            if (out.length) return out;
        }
        // 旧指令兼容：只有 ref1/ref2 时，映射为四视图 + 卖点图（生成图是结果，不入池）。
        if (record && (record.category || 'image') === 'instruction') {
            const mapped = [];
            const r1 = Number(record.ref1ImageId);
            const r2 = Number(record.ref2ImageId);
            if (r1 > 0) mapped.push({ imageId: r1, slotType: 'fourView' });
            if (r2 > 0) mapped.push({ imageId: r2, slotType: 'sellingPoint' });
            return mapped;
        }
        return [];
    }

    function normalize(record) {
        return {
            id: record.id || ('local-' + Math.random().toString(36).slice(2, 10)),
            content: String(record.content || ''),
            // The name of a saved prompt scheme. Plain history entries have
            // none — the wording is all there is.
            title: String(record.title || ''),
            category: CATEGORIES.indexOf(record.category) >= 0 ? record.category : 'image',
            favorite: !!record.favorite,
            pinned: !!record.pinned,
            // The cover thumbnail of a scheme — a library picture, served
            // through ``/api/thumb/{id}``. Empty when there is none.
            cover: String(record.cover || ''),
            coverImageId: record.coverImageId == null ? null : record.coverImageId,
            // The three pictures, kept apart. The cover is their stitched
            // result; these are the originals, so the panel can lay them
            // out one big + one or two small.
            ref1: String(record.ref1 || ''),
            ref2: String(record.ref2 || ''),
            gen: String(record.gen || ''),
            ref1ImageId: record.ref1ImageId == null ? null : record.ref1ImageId,
            ref2ImageId: record.ref2ImageId == null ? null : record.ref2ImageId,
            genImageId: record.genImageId == null ? null : record.genImageId,
            // 归档状态 —— 和项目文件夹的归档一样：归档只是把它从
            // 「进行中」列表里收起来，内容本身不动。
            archived: !!record.archived,
            archivedAt: record.archivedAt || '',
            createdAt: record.createdAt || Date.now(),
            // 记录自己的更新时间 —— 并入远端记录时用它判断哪份更新。
            updatedAt: record.updatedAt || record.createdAt || '',
            // 这张卡自己拥有的图片 —— 删卡片时只删这些。
            ownImages: Array.isArray(record.ownImages)
                ? record.ownImages.map(Number).filter((n) => !isNaN(n))
                : [],
            // 指令的四模块池图 [{imageId, slotType}] —— 旧记录在上行归一化时映射。
            poolImages: normalizePoolImages(record),
        };
    }

    /* ── 读 ───────────────────────────────────────────────────────── */

    function all() {
        return CACHE.slice();
    }

    /** One category, pinned first, newest first. */
    function list(category) {
        let records = all();
        if (category && category !== 'all') {
            records = records.filter((r) => r.category === category);
        }
        return records.sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            return b.createdAt - a.createdAt;
        });
    }

    /**
     * The 「我的收藏」 group.
     *
     * The favorites are not filtered by generation type — a prompt the
     * user starred is a prompt they want to find again, whatever type
     * the composer is currently on.
     */
    function favorites() {
        return all().filter((r) => r.favorite)
            .sort((a, b) => {
                if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
                return b.createdAt - a.createdAt;
            });
    }

    /**
     * The favorites that are still in force — the archived ones are not
     * here.
     *
     * 归档把一条提示词收起来：它在各个「收藏」列表里都不再出现，
     * 只有工作区面板的「已归档」里还找得到它 —— 恢复之后原样回来。
     */
    function activeFavorites() {
        return favorites().filter((r) => !r.archived);
    }

    /**
     * The favorites that carry a name or a cover.
     *
     * The composer's 「我的收藏」 list and the workspace's 「提示词」
     * panel show the same things, so they read the same list — this is
     * it, with the display metadata the two views need.
     */
    function favoritesWithMeta() {
        return favorites().map((record) => ({
            id: record.id,
            content: record.content,
            title: record.title || '',
            cover: record.cover || '',
            coverImageId: record.coverImageId == null ? null : record.coverImageId,
            // The three pictures — the panel lays them out itself.
            ref1: record.ref1 || '',
            ref2: record.ref2 || '',
            gen: record.gen || '',
            ref1ImageId: record.ref1ImageId == null ? null : record.ref1ImageId,
            ref2ImageId: record.ref2ImageId == null ? null : record.ref2ImageId,
            genImageId: record.genImageId == null ? null : record.genImageId,
            favorite: true,
            pinned: record.pinned,
            category: record.category,
            archived: !!record.archived,
            archivedAt: record.archivedAt || '',
            createdAt: record.createdAt,
            poolImages: normalizePoolImages(record),
        }));
    }

    /**
     * The 「进行中」 schemes — the favorites that are not archived.
     *
     * This is what the workspace's 「提示词」 panel shows under
     * 「进行中」: the schemes the user saved themselves, together with
     * the history prompts they starred.
     */
    function activeWithMeta() {
        return favoritesWithMeta().filter((item) => !item.archived);
    }

    /**
     * The 「已归档」 schemes — the favorites that were archived.
     *
     * Archiving only takes a scheme out of the 「进行中」 list; the
     * wording, the cover and the pictures stay exactly where they
     * were, so restoring brings the scheme back as it was.
     */
    function archivedWithMeta() {
        return favoritesWithMeta().filter((item) => item.archived);
    }

    /**
     * Every scheme, with the display metadata the panel needs.
     *
     * The 「全部」 half of the panel's capsule shows this — the
     * collected ones are only a part of what was ever saved.
     */
    function allWithMeta() {
        return all().map((record) => ({
            id: record.id,
            content: record.content,
            title: record.title || '',
            cover: record.cover || '',
            coverImageId: record.coverImageId == null ? null : record.coverImageId,
            ref1: record.ref1 || '',
            ref2: record.ref2 || '',
            gen: record.gen || '',
            ref1ImageId: record.ref1ImageId == null ? null : record.ref1ImageId,
            ref2ImageId: record.ref2ImageId == null ? null : record.ref2ImageId,
            genImageId: record.genImageId == null ? null : record.genImageId,
            favorite: !!record.favorite,
            pinned: record.pinned,
            category: record.category,
            archived: !!record.archived,
            archivedAt: record.archivedAt || '',
            createdAt: record.createdAt,
            poolImages: normalizePoolImages(record),
        }));
    }

    function isPinned(content) {
        return all().some((r) => r.content === content && r.pinned);
    }

    function isFavorite(content) {
        return all().some((r) => r.content === content && r.favorite);
    }

    /** The record with this exact content, if there is one. */
    function findByContent(content) {
        return all().find((r) => r.content === content) || null;
    }

    /* ── 写 ───────────────────────────────────────────────────────── */

    /**
     * The key a record is identified by.
     *
     * A plain history entry is identified by its wording — the same
     * sentence only ever takes one row. A saved scheme additionally
     * carries a title, and the title is part of its identity: two
     * schemes may well share the same wording under different names.
     */
    function identityKey(record) {
        const title = String((record && record.title) || '').trim();
        const content = String((record && record.content) || '').trim();
        return title ? title + '\u0000' + content : content;
    }

    /**
     * Add a prompt.
     *
     * 同内容不重复入库：命中已有记录时只把它挪到最前面（沿用旧
     * ``add()`` 的语义 —— 历史里同一句话只占一行）。
     *
     * 带标题的「提示词方案」按「标题 + 文案」判定身份，所以同一个
     * 标题再次保存就是更新那一条，换个标题就是另一条方案。
     */
    async function add(content, category, options) {
        const text = String(content || '').trim();
        if (!text) return null;
        const opts = options || {};
        // 工作区的「新建提示词」必须真新增一条 —— 标题或文案碰巧和旧
        // 方案一样时，不能悄悄把旧卡片改写掉，否则用户看到「已保存」，
        // 卡片总数却没变。
        const createOnly = !!opts.createOnly;
        const title = opts.title !== undefined ? String(opts.title || '').trim() : '';
        const key = identityKey({ title: title, content: text });
        const existing = createOnly ? null : CACHE.find((r) => identityKey(r) === key);
        const payload = {
            content: text,
            title: title,
            category: category || 'image',
            favorite: opts.favorite !== undefined ? !!opts.favorite : !!(existing && existing.favorite),
            pinned: opts.pinned !== undefined ? !!opts.pinned : !!(existing && existing.pinned),
        };
        if (createOnly) payload.createOnly = true;
        if (opts.coverImageId !== undefined && opts.coverImageId !== null) {
            payload.coverImageId = opts.coverImageId;
        }
        if (opts.ref1ImageId !== undefined && opts.ref1ImageId !== null) {
            payload.ref1ImageId = opts.ref1ImageId;
        }
        if (opts.ref2ImageId !== undefined && opts.ref2ImageId !== null) {
            payload.ref2ImageId = opts.ref2ImageId;
        }
        if (opts.genImageId !== undefined && opts.genImageId !== null) {
            payload.genImageId = opts.genImageId;
        }
        // 这张卡自己拥有的图片 —— 服务端靠它决定删卡片时能删哪些图。
        if (opts.ownImages !== undefined) {
            payload.ownImages = (opts.ownImages || []).slice();
        }
        if (opts.poolImages !== undefined) {
            payload.poolImages = normalizePoolImages({ poolImages: opts.poolImages, category: category });
        }
        try {
            const result = await json('/api/prompts', 'POST', payload);
            const record = result && result.prompt;
            if (record) {
                // 普通 add 用「身份」去重；显式新建只按 id 替换，
                // 否则同标题/同文案的旧卡会被新卡挤掉。
                CACHE = CACHE.filter((r) => r.id !== record.id &&
                    (createOnly || identityKey(r) !== key));
                CACHE.push(normalize(record));
                writeOffline(CACHE);
                emit('add', { content: text });
            }
            return record ? normalize(record) : null;
        } catch (err) {
            // 服务端不可用 —— 本地兜底，界面不中断。
            if (createOnly) {
                const created = normalize({
                    id: 'local-' + Date.now().toString(36) + '-' +
                        Math.random().toString(36).slice(2, 8),
                    content: text,
                    title: title,
                    category: payload.category,
                    favorite: payload.favorite,
                    pinned: payload.pinned,
                    coverImageId: opts.coverImageId,
                    ref1ImageId: opts.ref1ImageId,
                    ref2ImageId: opts.ref2ImageId,
                    genImageId: opts.genImageId,
                    ownImages: opts.ownImages || [],
                    poolImages: opts.poolImages,
                    createdAt: Date.now(),
                });
                CACHE.push(created);
                writeOffline(CACHE);
                emit('add', { content: text });
                return created;
            }
            const fallback = normalize({
                id: existing ? existing.id : null,
                content: text,
                title: title,
                category: payload.category,
                favorite: payload.favorite,
                pinned: payload.pinned,
                coverImageId: opts.coverImageId,
                // 归档状态是记录自己的 —— 重新写一条不能把它从
                // 「已归档」里放出来。
                archived: existing ? existing.archived : false,
                archivedAt: existing ? existing.archivedAt : '',
                createdAt: existing ? existing.createdAt : Date.now(),
            });
            CACHE = CACHE.filter((r) => identityKey(r) !== key);
            CACHE.push(fallback);
            writeOffline(CACHE);
            emit('add', { content: text });
            return fallback;
        }
    }

    /**
     * Upload a cover picture and get its library id back.
     *
     * The cover is stitched together in the browser (see
     * ``prompt-cover.js``) and then handed to the gallery's own import
     * path — so it becomes a real library picture that can be
     * thumbnailed and cleaned up with the rest of the library.
     *
     * @param {Blob} blob the stitched cover
     * @returns {Promise<{imageId: number, url: string}>}
     */
    async function uploadCover(blob) {
        if (!blob) return null;
        const form = new FormData();
        form.append('file', blob, 'prompt-cover.png');
        const response = await fetch('/api/prompts/cover', { method: 'POST', body: form });
        let payload = null;
        try { payload = await response.json(); } catch (_err) { payload = null; }
        if (!response.ok || !payload || !payload.imageId) {
            const detail = (payload && (payload.error || payload.detail)) || ('HTTP ' + response.status);
            throw new Error(detail);
        }
        return payload;
    }

    /**
     * Upload the pictures of a scheme and get their ids back.
     *
     * The panel shows the originals — one big beside one or two small —
     * so they go into the library on their own.
     *
     * Every picture is posted under **its own slot name** (``ref1`` /
     * ``ref2`` / ``gen``), and the server echoes that name back. The
     * caller matches on the name, so a picture that fails to upload
     * cannot push the others into the wrong slot.
     *
     * @param {Array<{slot: string, blob: Blob}>} uploads the pictures
     * @returns {Promise<Array<object>>} one entry per picture
     */
    async function uploadAssets(uploads) {
        const list = (uploads || []).filter((u) => u && u.blob);
        if (!list.length) return [];
        const form = new FormData();
        list.forEach((upload) => {
            // ``slot`` is the name of the picture's place; ``key`` is
            // the older spelling of the same thing.
            const slot = upload.slot || upload.key || 'file';
            form.append(slot, upload.blob, 'prompt-asset-' + slot + '.png');
        });
        const response = await fetch('/api/prompts/assets', { method: 'POST', body: form });
        let payload = null;
        try { payload = await response.json(); } catch (_err) { payload = null; }
        if (!response.ok || !payload || !payload.assets) {
            const detail = (payload && (payload.error || payload.detail)) || ('HTTP ' + response.status);
            throw new Error(detail);
        }
        return payload.assets;
    }

    /**
     * 把**服务端**建好的提示词并进缓存。
     *
     * 助手（图库助手）在服务端直接建了卡片时，走的就是这条道 ——
     * 卡片已经在库里了，但浏览器这份缓存还不知道它，工作区「提示词」
     * 面板就会少一张。所以服务端随工具结果带一条
     * ``prompts.upsert`` 指令，前端照着并一次。
     *
     * 并的是**同一条记录**（按 id），所以重复收到同一条指令不会
     * 变成两张卡片 —— 刷新页面后回放历史时也会再收到一次。
     */
    function applyRemote(record) {
        if (!record || !record.id) return null;
        const next = normalize(record);
        const index = CACHE.findIndex((r) => r.id === next.id);
        if (index >= 0) {
            // 缓存里的这条更新（用户后来改过）就别用旧记录盖回去。
            //
            // 只有两边都是同一个格式的时间戳才比 —— 本地兜底记录用的
            // 是毫秒数，和服务端的「年-月-日 时:分:秒」没法直接比。
            const cached = CACHE[index];
            if (_same_time_format(cached && cached.updatedAt,
                                  next.updatedAt)
                && String(cached.updatedAt) > String(next.updatedAt)) {
                return cached;
            }
            CACHE = CACHE.slice();
            CACHE[index] = next;
        } else {
            CACHE = CACHE.concat([next]);
        }
        writeOffline(CACHE);
        emit('upsert', { id: next.id });
        return next;
    }

    /** 两个时间戳是不是同一种格式（只有同格式才谈得上比大小）。 */
    function _same_time_format(a, b) {
        if (!a || !b) return false;
        if (typeof a !== typeof b) return false;
        if (typeof a !== 'string') return false;
        // 服务端的时间戳长度固定（19 个字符）。
        return a.length === b.length && a.length === 19;
    }

    /**
     * 处理一条来自服务端的「提示词指令」。
     *
     * 目前只有一种：``prompts.upsert`` —— 助手在服务端建了张卡片，
     * 把它并进缓存。
     *
     * 这条指令会从好几条路过来：实时事件、落库的轨迹、刷新后的回放。
     * 全部收敛到这里，所以只有一处地方知道「卡片怎么进缓存」。
     *
     * @param {object} action the UI instruction
     * @returns {boolean} whether the action was handled
     */
    function applyAction(action) {
        if (!action || action.type !== 'prompts.upsert') return false;
        const record = action.payload && action.payload.prompt;
        if (!record) return false;
        applyRemote(record);
        return true;
    }

    async function remove(id) {
        const backup = CACHE;
        CACHE = CACHE.filter((r) => r.id !== id);
        writeOffline(CACHE);
        emit('remove', { id: id });
        try {
            await api('/api/prompts/' + encodeURIComponent(id), { method: 'DELETE' });
        } catch (err) {
            // 服务端本来就没有这条记录 —— 本地已经删掉了，目的达到了。
            if (!isNotFound(err)) {
                CACHE = backup;
                writeOffline(CACHE);
                emit('remove', { id: id });
                throw err;
            }
        }
    }

    async function update(id, patch) {
        const record = CACHE.find((r) => r.id === id);
        if (!record) return null;
        const body = {};
        if (patch.content !== undefined) body.content = String(patch.content).trim();
        if (patch.category !== undefined) body.category = patch.category;
        if (patch.title !== undefined) body.title = String(patch.title || '').trim();
        if (patch.favorite !== undefined) body.favorite = !!patch.favorite;
        if (patch.coverImageId !== undefined) body.coverImageId = patch.coverImageId;
        if (patch.ref1ImageId !== undefined) body.ref1ImageId = patch.ref1ImageId;
        if (patch.ref2ImageId !== undefined) body.ref2ImageId = patch.ref2ImageId;
        if (patch.genImageId !== undefined) body.genImageId = patch.genImageId;
        // 这张卡自己拥有的图片 —— 服务端靠它决定删卡片时能删哪些图。
        if (patch.ownImages !== undefined) body.ownImages = (patch.ownImages || []).slice();
        if (patch.poolImages !== undefined) {
            body.poolImages = patch.poolImages === null ? null
                : normalizePoolImages({ poolImages: patch.poolImages, category: patch.category || record.category });
        }
        const result = await json('/api/prompts/' + encodeURIComponent(id), 'PATCH', body);
        const next = result && result.prompt;
        if (next) {
            CACHE = CACHE.map((r) => (r.id === id ? normalize(next) : r));
            writeOffline(CACHE);
            emit('update', { id: id });
        }
        return next ? normalize(next) : null;
    }

    /**
     * 收藏 / 取消收藏。
     *
     * 服务端找不到这条记录时（本地兜底记录、或者服务端刚重启过），
     * 直接把这条提示词重新写回去 —— 否则收藏会永远失败，而用户
     * 只是点了一个爱心。
     */
    async function setFavorite(id, favorite) {
        const record = CACHE.find((r) => r.id === id);
        if (!record) return null;
        let result;
        try {
            result = await json('/api/prompts/' + encodeURIComponent(id) + '/favorite',
                'POST', { favorite: !!favorite });
        } catch (err) {
            if (!isNotFound(err)) throw err;
            // 记录在服务端不存在 —— 重新写一条。
            const recreated = await add(record.content, record.category, {
                favorite: !!favorite,
                pinned: record.pinned,
            });
            return recreated;
        }
        const next = result && result.prompt;
        if (next) {
            CACHE = CACHE.map((r) => (r.id === id ? normalize(next) : r));
            writeOffline(CACHE);
            emit('favorite', { id: id, favorite: !!favorite });
        }
        return next ? normalize(next) : null;
    }

    async function togglePin(id) {
        const record = CACHE.find((r) => r.id === id);
        if (!record) return false;
        const result = await json('/api/prompts/' + encodeURIComponent(id) + '/pin',
            'POST', { pinned: !record.pinned });
        const next = result && result.prompt;
        if (next) {
            CACHE = CACHE.map((r) => (r.id === id ? normalize(next) : r));
            writeOffline(CACHE);
            emit('pin', { id: id, pinned: !!next.pinned });
            return next.pinned;
        }
        return !record.pinned;
    }

    /**
     * 归档 / 取消归档。
     *
     * 归档只是把这条提示词从「进行中」列表里收起来 —— 文案、封面、
     * 那几张原图都还在库里，取消归档后原样回来。
     */
    async function setArchived(id, archived) {
        const record = CACHE.find((r) => r.id === id);
        if (!record) return null;
        const result = await json('/api/prompts/' + encodeURIComponent(id) + '/archive',
            'POST', { archived: !!archived });
        const next = result && result.prompt;
        if (next) {
            CACHE = CACHE.map((r) => (r.id === id ? normalize(next) : r));
            writeOffline(CACHE);
            emit('archive', { id: id, archived: !!archived });
            return normalize(next);
        }
        return null;
    }

    /* ── 启动加载 ─────────────────────────────────────────────────── */

    /**
     * 首次启动时把 localStorage 里的旧记录搬上服务端。
     *
     * 只搬一次 —— ``MIGRATED_KEY`` 记住这件事，搬完就删掉旧 key，
     * 这样用户在管理窗口删掉的提示词不会又冒出来。
     */
    async function migrateLegacy() {
        try {
            if (window.localStorage.getItem(MIGRATED_KEY)) return;
        } catch (_err) { /* ignore */ }

        let legacy = [];
        let legacyPinned = [];
        try {
            legacy = JSON.parse(window.localStorage.getItem(LEGACY_HISTORY_KEY) || '[]');
            legacyPinned = JSON.parse(window.localStorage.getItem(LEGACY_PINNED_KEY) || '[]');
        } catch (_err) { /* ignore */ }
        if (!Array.isArray(legacy)) legacy = [];
        if (!Array.isArray(legacyPinned)) legacyPinned = [];

        const local = readOffline();
        const known = new Set(local.map((r) => r.content));

        const pending = [];

        // The localStorage records go up first — they are the ones the
        // user actually had before the upgrade. The server may already
        // hold some of them (the user used two browsers), and the API
        // de-duplicates by content, so posting them all is safe.
        local.forEach((record) => {
            if (!record.content) return;
            known.add(record.content);
            pending.push({
                content: record.content,
                category: record.category || 'image',
                favorite: !!record.favorite,
                pinned: !!record.pinned,
            });
        });

        // Then the older flat history lists.
        legacy.forEach((content) => {
            if (!content || known.has(content)) return;
            known.add(content);
            pending.push({
                content: content,
                category: 'image',
                favorite: false,
                pinned: legacyPinned.indexOf(content) >= 0,
            });
        });

        let allUploaded = true;
        for (const item of pending) {
            try {
                await json('/api/prompts', 'POST', item);
            } catch (err) {
                // 服务端不可用 —— 标记这次没搬完，下次再试。
                allUploaded = false;
            }
        }

        try {
            window.localStorage.removeItem(LEGACY_HISTORY_KEY);
            window.localStorage.removeItem(LEGACY_PINNED_KEY);
        } catch (_err) { /* ignore */ }

        // The flag is only set once everything is on the server.
        //
        // If a write failed (the gallery is still starting, the disk is
        // full), the flag must *not* be set — otherwise the records that
        // did not make it would be lost for good, because the local
        // copies are the only place they exist.
        if (!pending.length || allUploaded) {
            try {
                window.localStorage.setItem(MIGRATED_KEY, '1');
            } catch (_err) { /* ignore */ }
        }
    }

    /* ── 实时同步（服务端 → 浏览器）──────────────────────────────── */

    /**
     * 订阅服务端的提示词变更流。
     *
     * 提示词住在服务端的 ``library.db`` 里，写它的人**不止浏览器**：
     * 图库助手在服务端建的卡片、另一个浏览器窗口改的提示词，
     * 都落在同一个库里。
     *
     * 以前浏览器只在**自己**写完的时候重画界面（``emit()``），
     * 所以服务端建的那张卡片要等页面刷新才看得见 —— 输入栏的
     * 「我的提示词」浮层里没有它。
     *
     * 这条流补的就是这个缺口：服务端每次写完提示词都广播一次，
     * 这里收到之后把最新的清单拉回来，重画所有看得到提示词的界面。
     *
     * 断线由 ``EventSource`` 自己重连（浏览器自带退避）—— 中断期间
     * 漏掉的变更，靠重连后的那次全量拉取补齐。
     */
    //: 合并连续的事件，避免一次批量写入触发多次全量拉取。
    const REFRESH_DEBOUNCE_MS = 200;
    let refreshTimer = null;

    /**
     * 安排一次「从服务端重拉」。
     *
     * 服务端批量写（导入、助手建卡）时事件会连着来好几条，
     * 每条都拉一次全量就白费了；这里把它们并成一次。
     */
    function scheduleRefreshFromServer() {
        if (refreshTimer) return;
        refreshTimer = setTimeout(() => {
            refreshTimer = null;
            refreshFromServer();
        }, REFRESH_DEBOUNCE_MS);
    }

    function subscribeServerStream() {
        if (typeof window.EventSource === 'undefined') return;
        if (streamSource) return;

        let source;
        try {
            source = new window.EventSource('/api/prompts/stream');
        } catch (_err) {
            return;
        }
        streamSource = source;

        source.addEventListener('prompts', () => {
            // 服务端说「变了」—— 拉一次全量，重画界面。
            //
            // 拉全量而不是直接用帧里那条记录：帧里带的是**一条**提示词，
            // 而界面上的列表是整个库。全量拉一次最简单，也最不会错。
            // 连续的事件合并成一次（见 scheduleRefreshFromServer）。
            scheduleRefreshFromServer();
        });

        source.addEventListener('error', () => {
            // EventSource 自己会重连。这里的分支只是记一笔状态 ——
            // 连接断着的时候界面照常能用，只是暂时不实时。
            streamState = 'error';
        });
        source.addEventListener('open', () => {
            streamState = 'open';
        });
    }

    /**
     * 从服务端重新拉一次清单。
     *
     * 拉完之后广播一次变更，让所有看得到提示词的界面重画。
     *
     * 拉取失败就**什么都不做** —— 缓存里已有的数据比半截数据好，
     * 下一次变更会再试一次。
     */
    let refreshing = false;
    let refreshAgain = false;
    async function refreshFromServer() {
        if (refreshing) {
            // 正在拉的时候又来了变更 —— 拉完再来一次，别把这次丢掉。
            refreshAgain = true;
            return;
        }
        refreshing = true;
        try {
            const records = await fetchPromptCatalog();
            const next = records.map(normalize);
            // 缓存没变就别重画 —— 免得界面无缘无故地闪一下。
            if (_sameRecords(next, CACHE)) return;
            CACHE = next;
            writeOffline(CACHE);
            emit('sync', null);
        } catch (_err) {
            // 服务端暂时不可达 —— 保留现有缓存，等下一次变更。
        } finally {
            refreshing = false;
            if (refreshAgain) {
                refreshAgain = false;
                scheduleRefreshFromServer();
            }
        }
    }

    /**
     * 两份清单是不是同一批数据。
     *
     * **不比顺序** —— 服务端按「置顶优先、新的在前」排，本地缓存
     * 是按写入顺序排的（本地兜底记录走的是另一条路）。顺序不同
     * 不代表内容变了，按 id 归一之后再比。
     */
    function _sameRecords(a, b) {
        if (a.length !== b.length) return false;
        const key = (r) => [
            r.id,
            r.updatedAt || '',
            r.favorite ? 1 : 0,
            r.pinned ? 1 : 0,
            r.archived ? 1 : 0,
            r.content || '',
            r.title || '',
        ].join(' ');
        const left = a.map(key).sort();
        const right = b.map(key).sort();
        for (let i = 0; i < left.length; i += 1) {
            if (left[i] !== right[i]) return false;
        }
        return true;
    }

    /**
     * 从服务端拉全量，填进内存缓存。
     *
     * 页面启动时调一次；返回的 Promise 挂在 ``store.ready`` 上。
     *
     * The order matters: the migration runs *before* the first fetch, so
     * the localStorage records are uploaded while they are still there.
     * Fetching first would overwrite the local backup with the server's
     * answer, and a prompt that only ever existed in this browser would
     * be lost before it had a chance to be migrated.
     */
    async function load() {
        await migrateLegacy();
        try {
            const records = await fetchPromptCatalog();
            CACHE = records.map(normalize);
            writeOffline(CACHE);
        } catch (err) {
            // 服务端不可用 —— 用 localStorage 的副本兜底。
            CACHE = readOffline().map(normalize);
        }
        emit('load', null);
        return CACHE;
    }

    const ready = load();

    // 订阅服务端的变更流 —— 让**别人**写的提示词也能实时出现。
    subscribeServerStream();

    const store = {
        CATEGORIES: CATEGORIES,
        CATEGORY_LABELS: CATEGORY_LABELS,
        CHANGE_EVENT: CHANGE_EVENT,
        ready: ready,
        load: load,
        all: all,
        list: list,
        favorites: favorites,
        activeFavorites: activeFavorites,
        favoritesWithMeta: favoritesWithMeta,
        activeWithMeta: activeWithMeta,
        archivedWithMeta: archivedWithMeta,
        allWithMeta: allWithMeta,
        isPinned: isPinned,
        isFavorite: isFavorite,
        findByContent: findByContent,
        add: add,
        applyRemote: applyRemote,
        applyAction: applyAction,
        remove: remove,
        update: update,
        setFavorite: setFavorite,
        setArchived: setArchived,
        togglePin: togglePin,
        uploadCover: uploadCover,
        uploadAssets: uploadAssets,
        migrateLegacy: migrateLegacy,
        onChange: onChange,
        // 变更流的状态 —— 界面上可以用它显示「实时同步已连接」。
        streamState: () => streamState,
        // 手动从服务端重拉一次（连接断了之后的兜底）。
        refresh: refreshFromServer,
    };

    window.MagpiePromptStore = store;
})(window);
