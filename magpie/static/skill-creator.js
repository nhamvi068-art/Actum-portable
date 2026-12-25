/**
 * MagpieSkillCreator — the 「导入 Skill」 dialog.
 *
 * ── 为什么只剩导入这一种形态 ────────────────────────────────────────
 *
 * 以前这里有两套界面：
 *
 *   1. **9 步创建向导** —— 名称 / 中文名 / 介绍 / 内容 / 场景 / 用法 /
 *      产出 / 类型 / 封面，一步一步填。
 *   2. **单页导入** —— 选一个技能文件夹或一个 SKILL.md，一屏看完。
 *
 * 第 1 套和「技能管理」窗口的表单是**同一件事的两次实现**：同样的
 * 字段、同样的校验、同样的落盘规则，却各写了一遍。结果是描述在文件
 * 和数据库之间对不上，「使用场景 / 输出内容」这类字段只有向导写得
 * 进去（管理窗口改不了），改一个字段要改两处。
 *
 * 现在创建与编辑**只有一条路**：
 *
 *   - 技能管理窗口是唯一的编辑器（新建 / 编辑 / AI 草稿都走它）。
 *   - 这里只保留**导入已有 Skill** —— 它有独立的形态：从磁盘读一个
 *     别人写好的技能目录，这一步没法用「新建」代替。
 *
 * 导入完成后技能就躺在技能库里，剩下所有字段都能在管理窗口里改。
 *
 * It is a plain DOM dialog — no framework, no build step, the same
 * shape as ``skill-manager.js``.
 */
(function (window) {
    'use strict';

    const AMP = String.fromCharCode(38);
    const LT = String.fromCharCode(60);
    const GT = String.fromCharCode(62);
    const QUOT = String.fromCharCode(34);

    function esc(value) {
        return String(value == null ? '' : value)
            .split(AMP).join(AMP + 'amp;')
            .split(LT).join(AMP + 'lt;')
            .split(GT).join(AMP + 'gt;')
            .split(QUOT).join(AMP + 'quot;');
    }

    function icon(name, size) {
        const px = size || 14;
        const paths = {
            close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
            upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/>',
            folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
            file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
            check: '<path d="M20 6 9 17l-5-5"/>',
            download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>',
        };
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (paths[name] || '') + '</svg>';
    }

    /** The field schema — the one true copy, in ``skill-model.js``. */
    function model() {
        return window.MagpieSkillModel || null;
    }

    const STATE = {
        open: false,
        busy: false,
        error: '',
        // The name the skill gets. It comes from the SKILL.md, and the
        // user can change it before importing.
        title: '',
        // The Chinese display name.
        displayName: '',
        description: '',
        // The files read off the disk.
        files: [],
        activeFile: 'SKILL.md',
        // The directory names that are already taken — read from the
        // server right before the import, so the new skill never lands
        // on top of an existing one.
        knownNames: [],
    };

    let overlay = null;

    function store() {
        return window.MagpieSkillStore || null;
    }

    function toast(message, kind) {
        const manager = window.MagpieSkillManager;
        if (manager && typeof manager.toast === 'function') {
            manager.toast(message, kind);
            return;
        }
        const node = document.getElementById('skToast');
        if (!node) return;
        node.textContent = message || '';
        node.className = 'sk-toast' + (kind ? ' sk-toast--' + kind : '');
        node.style.display = message ? 'block' : 'none';
        if (message) {
            setTimeout(() => { node.style.display = 'none'; }, 2600);
        }
    }

    /* ── Rendering ──────────────────────────────────────────────────── */

    function activeContent() {
        const file = STATE.files.find((item) => item.path === STATE.activeFile);
        return file ? file.content : '';
    }

    function setActiveContent(value) {
        const file = STATE.files.find((item) => item.path === STATE.activeFile);
        if (file) file.content = value;
    }

    function renderFiles() {
        if (!STATE.files.length) return '';
        const rows = STATE.files.map((file) =>
            '<button type="button" class="skd__file' +
            (file.path === STATE.activeFile ? ' is-active' : '') +
            '" data-skd-file="' + esc(file.path) + '">' +
            esc(file.path) + '</button>').join('');
        return '<div class="skd__files">' +
            '<div class="skd__fileshead">目录（' + STATE.files.length + ' 个文件）</div>' +
            rows +
            '</div>';
    }

    /**
     * The import box.
     *
     * Two ways in:
     *
     *   1. pick a **folder** — the whole skill directory is read off the
     *      disk and every file comes along (scripts, references, …);
     *   2. pick a single **SKILL.md** — only the document itself.
     *
     * Both fill the editor, so the user can still edit before saving.
     */
    function renderImportBox() {
        return '<div class="skd__import">' +
            '<div class="skd__importrow">' +
            '<button type="button" class="skd__importbtn" data-skd-importdir>' +
            icon('folder', 14) + '选择 Skill 文件夹</button>' +
            '<button type="button" class="skd__importbtn" data-skd-importmd>' +
            icon('file', 14) + '选择 SKILL.md</button>' +
            // 「导出技能」存下来的就是 zip —— 导出完拿去别的机器装，
            // 走的就是这一条。
            '<button type="button" class="skd__importbtn" data-skd-importzip>' +
            icon('download', 14) + '选择技能包 (.zip)</button>' +
            '<input type="file" hidden data-skd-dirdinput webkitdirectory directory />' +
            '<input type="file" accept=".md,text/markdown" hidden data-skd-importmdinput />' +
            '<input type="file" accept=".zip,application/zip" hidden data-skd-importzipinput />' +
            '</div>' +
            '<div class="skd__importhint">' +
            (STATE.files.length
                ? '已读取 ' + STATE.files.length + ' 个文件，可以在下面继续编辑。'
                : '文件夹会连同脚本等附件一起导入；只选 SKILL.md 时只导入文档本身。') +
            '</div>' +
            '</div>';
    }

    function render() {
        if (!overlay) return;
        const body = overlay.querySelector('[data-skd-body]');
        const error = STATE.error
            ? '<div class="skd__error">' + esc(STATE.error) + '</div>' : '';
        // The usage sections are read once — the render below asks for
        // them several times.
        const sections = readSections();

        body.innerHTML = error +
            '<div class="skd__panels skd__panels--flat">' +
            // ── 1. 选文件 ──────────────────────────────────────
            '<section class="skd__section">' +
            '<h3 class="skd__paneltitle">选择要导入的 Skill</h3>' +
            '<p class="skd__panelhint">可以选整个技能文件夹（连脚本一起导入），' +
            '也可以只选一个 SKILL.md</p>' +
            renderImportBox() +
            '</section>' +
            // ── 2. 文件与内容 ───────────────────────────────────
            (STATE.files.length
                ? '<section class="skd__section">' +
                  '<h3 class="skd__paneltitle">文件与内容</h3>' +
                  '<p class="skd__panelhint">导入后可以继续编辑，保存时以这里的内容为准</p>' +
                  '<div class="skd__split">' +
                  renderFiles() +
                  '<div class="skd__editor">' +
                  '<div class="skd__editorhead">' +
                  '<span class="skd__editortitle">' + esc(STATE.activeFile) + '</span>' +
                  '<button type="button" class="skd__upload" data-skd-uploadmd>' +
                  icon('upload', 12) + '上传 SKILL.md</button>' +
                  '<input type="file" accept=".md,text/markdown" hidden data-skd-mdinput />' +
                  '</div>' +
                  '<textarea class="skd__textarea skd__textarea--code" data-skd-content ' +
                  'spellcheck="false">' + esc(activeContent()) + '</textarea>' +
                  '</div></div>' +
                  '</section>'
                : '') +
            // ── 3. 名称与介绍 ───────────────────────────────────
            '<section class="skd__section">' +
            '<h3 class="skd__paneltitle">名称与介绍</h3>' +
            '<p class="skd__panelhint">已从 SKILL.md 自动带出，可以改</p>' +
            '<div class="skd__grid2">' +
            '<div class="skd__field">' +
            '<label class="skd__label">中文名</label>' +
            '<input type="text" class="skd__input" data-skd-displayname value="' +
            esc(STATE.displayName) + '" placeholder="例如：皮克斯动画广告" />' +
            '<div class="skd__tip">技能列表里显示的就是它。</div>' +
            '</div>' +
            '<div class="skd__field">' +
            '<label class="skd__label">目录名</label>' +
            '<input type="text" class="skd__input" data-skd-title value="' +
            esc(STATE.title) + '" placeholder="pixar-animated-ad" />' +
            '<div class="skd__tip">磁盘上的目录名，只能用英文、数字、下划线和连字符。' +
            '留空的话用中文名自动生成。</div>' +
            '</div>' +
            '</div>' +
            '<div class="skd__field">' +
            '<label class="skd__label">一句介绍</label>' +
            '<input type="text" class="skd__input" data-skd-desc value="' +
            esc(STATE.description) + '" placeholder="简述这个 Skill 的能力" />' +
            '</div>' +
            '</section>' +
            // ── 4. 说明 ─────────────────────────────────────────
            (sections.any
                ? '<section class="skd__section">' +
                  '<h3 class="skd__paneltitle">从 SKILL.md 里读到的说明</h3>' +
                  '<p class="skd__panelhint">这些章节会原样保留。' +
                  '导入后也能在「技能管理」窗口里改。</p>' +
                  '<div class="skd__grid2">' +
                  (sections.scenario
                      ? '<div class="skd__field"><label class="skd__label">使用场景</label>' +
                        '<div class="skd__readonly">' + esc(sections.scenario) +
                        '</div></div>'
                      : '') +
                  (sections.usage
                      ? '<div class="skd__field"><label class="skd__label">如何使用</label>' +
                        '<div class="skd__readonly">' + esc(sections.usage) +
                        '</div></div>'
                      : '') +
                  (sections.output
                      ? '<div class="skd__field"><label class="skd__label">输出内容</label>' +
                        '<div class="skd__readonly">' + esc(sections.output) +
                        '</div></div>'
                      : '') +
                  '</div>' +
                  '</section>'
                : '') +
            '</div>';

        const foot = overlay.querySelector('[data-skd-foot]');
        if (foot) {
            foot.innerHTML =
                '<span class="skd__hint">导入后的技能默认未启用 —— 看过脚本后再启用。</span>' +
                '<span class="skd__spacer"></span>' +
                '<button type="button" class="skd__btn" data-skd-close>取消</button>' +
                '<button type="button" class="skd__btn skd__btn--primary" data-skd-save' +
                (STATE.files.length ? '' : ' disabled') + '>' +
                (STATE.busy ? '导入中…' : '导入') + '</button>';
        }
    }

    /** The usage sections of the imported SKILL.md. */
    function readSections() {
        const m = model();
        const file = STATE.files.find((item) => item.path === 'SKILL.md');
        if (!m || !file) return { scenario: '', usage: '', output: '', any: false };
        const sections = m.parseSections(file.content);
        sections.any = !!(sections.scenario || sections.usage || sections.output);
        return sections;
    }

    /* ── Actions ────────────────────────────────────────────────────── */

    function reset() {
        STATE.title = '';
        STATE.displayName = '';
        STATE.description = '';
        STATE.files = [];
        STATE.activeFile = 'SKILL.md';
        STATE.knownNames = [];
        STATE.error = '';
        STATE.busy = false;
    }

    function build() {
        if (overlay) return;
        overlay = document.createElement('div');
        overlay.className = 'skd-overlay';
        overlay.innerHTML =
            '<div class="skd skd--wide" role="dialog" ' +
            'aria-modal="true" aria-label="导入 Skill">' +
            '<div class="skd__head">' +
            '<span class="skd__title">导入 Skill</span>' +
            '<span class="skd__spacer"></span>' +
            '<button type="button" class="skd__close" data-skd-close title="关闭" ' +
            'aria-label="关闭">' + icon('close', 15) + '</button>' +
            '</div>' +
            '<div class="skd__main skd__main--flat">' +
            '<div class="skd__body" data-skd-body></div>' +
            '</div>' +
            '<div class="skd__foot" data-skd-foot></div>' +
            '</div>';
        document.body.appendChild(overlay);
        bind(overlay);
        render();
    }

    function destroy() {
        if (!overlay) return;
        overlay.remove();
        overlay = null;
        STATE.open = false;
    }

    /**
     * Open the dialog.
     *
     * There is only one mode now — the import page. ``options.import``
     * is accepted so the old callers keep working.
     */
    function open(options) {
        reset();
        build();
        STATE.open = true;
        render();
    }

    function close() {
        destroy();
    }

    /* ── Importing an existing skill ────────────────────────────────── */

    // 技能包接受的后缀 —— 与服务端 ``manifest.ALLOWED_SUFFIXES`` 一致。
    // 导入时先在本地挡掉不合规的文件，免得整包被服务端拒绝。
    const ALLOWED_SUFFIXES = [
        '.md', '.py', '.js', '.mjs', '.cjs', '.ts', '.sh',
        '.json', '.yaml', '.yml', '.toml', '.lock', '.txt',
    ];

    // 技能包不接受的目录名（缓存、依赖、任务目录）。
    const FORBIDDEN_PARTS = [
        'node_modules', 'venv', 'env', '__pycache__', 'in', 'out',
        'pending', 'artifacts',
    ];

    // 凭据类文件名不接受 —— 与服务端 ``manifest.CREDENTIAL_RE`` 一致。
    const CREDENTIAL_RE = /(credential|secret|password|token|private[-_]?key)/i;

    // 相对路径的深度与长度上限 —— 与服务端 ``manifest`` 一致。
    const MAX_PATH_DEPTH = 8;
    const MAX_PATH_LENGTH = 240;

    /** A file path the server would accept. */
    function isImportablePath(path) {
        const normalized = String(path || '').replace(/\\/g, '/');
        if (!normalized || normalized.startsWith('/') || normalized.includes(':')) return false;
        const parts = normalized.split('/').filter(Boolean);
        if (!parts.length) return false;
        if (parts.length > MAX_PATH_DEPTH) return false;
        if (normalized.length > MAX_PATH_LENGTH) return false;
        if (parts.some((part) => part.startsWith('.'))) return false;
        if (parts.some((part) => FORBIDDEN_PARTS.indexOf(part.toLowerCase()) >= 0)) return false;
        const lower = normalized.toLowerCase();
        if (!ALLOWED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return false;
        if (CREDENTIAL_RE.test(normalized)) return false;
        return true;
    }

    /**
     * Fill the name and description from an imported SKILL.md.
     *
     * Only the **empty** fields are filled — the user may have typed
     * something already and that wins.
     */
    function adoptFromSkillMd(markdown) {
        const m = model();
        if (!m) return;
        const front = m.parseFrontmatter(markdown);
        if (front.name) {
            // The frontmatter name may be Chinese — it is a **display**
            // name, not a folder name. It goes into the Chinese field,
            // and the folder name is only filled when the frontmatter
            // already holds an English safe identifier.
            if (!STATE.displayName.trim()) STATE.displayName = front.name;
            if (!STATE.title.trim() && m.isValidDirName(front.name)) {
                STATE.title = front.name;
            }
        }
        if (front.description && !STATE.description.trim()) {
            STATE.description = front.description;
        }
    }

    /** Read one file as text. */
    function readFileText(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('读取失败'));
            reader.readAsText(file, 'utf-8');
        });
    }

    /** The file name without its extension: ``a.zip`` -> ``a``. */
    function fileBaseName(filename) {
        return String(filename || '').replace(/\.[^.]+$/, '').trim();
    }

    /** Is this a usable folder name? (English, safe characters.) */
    function isValidDirName(name) {
        const m = model();
        if (m) return m.isValidDirName(name);
        return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(String(name || ''));
    }

    /**
     * Import a whole skill **directory**.
     *
     * The picked folder is the root: its own name is dropped from the
     * paths, so ``my-skill/run.py`` inside the folder becomes
     * ``run.py`` in the skill.
     */
    async function importDirectory(fileList) {
        const files = Array.from(fileList || []);
        if (!files.length) return;
        // The common prefix is the picked folder itself — strip it.
        const first = files[0].webkitRelativePath || files[0].name;
        const root = first.split('/')[0];
        const collected = [];
        for (const file of files) {
            const relative = (file.webkitRelativePath || file.name)
                .split('/').slice(1).join('/');
            if (!relative || !isImportablePath(relative)) continue;
            const content = await readFileText(file);
            collected.push({ path: relative, content: content });
        }
        if (!collected.length) {
            STATE.error = '这个文件夹里没有可以导入的文件（只接受源码与说明文件）。';
            render();
            return;
        }
        collected.sort((a, b) => a.path.localeCompare(b.path));
        STATE.files = collected;
        const skillMd = collected.find((item) => item.path === 'SKILL.md');
        if (skillMd) {
            STATE.activeFile = 'SKILL.md';
            adoptFromSkillMd(skillMd.content);
            STATE.error = '';
        } else {
            STATE.activeFile = collected[0].path;
            STATE.error = '这个文件夹里没有 SKILL.md —— 技能包里必须有它。';
        }
        // 没有 frontmatter 时，文件夹名就是最好的名字来源。
        const m = model();
        if (!STATE.title.trim() && root) {
            // The folder name is already a filesystem directory, so it is
            // a valid folder name in most cases. It still has to pass the
            // server's rule — a folder called ``我的技能`` would be
            // rejected.
            if (!m || m.isValidDirName(root)) STATE.title = root;
            if (!STATE.displayName.trim()) STATE.displayName = root;
        }
        render();
    }

    /** Import a single SKILL.md file. */
    async function importSkillMd(file) {
        if (!file) return;
        const content = await readFileText(file);
        STATE.files = [{ path: 'SKILL.md', content: content }];
        STATE.activeFile = 'SKILL.md';
        adoptFromSkillMd(content);
        STATE.error = '';
        // 文件名（去掉后缀）是名字的兜底来源。
        if (!STATE.title.trim() && file.name) {
            const base = file.name.replace(/\.[^.]+$/, '');
            if (base) {
                // The file name is only usable as a folder name when it
                // is an English safe identifier — ``我的技能.md`` is not.
                const m = model();
                if (!m || m.isValidDirName(base)) STATE.title = base;
                if (!STATE.displayName.trim()) STATE.displayName = base;
            }
        }
        render();
    }

    /**
     * 导入一个 zip 技能包。
     *
     * 解包在**服务端**做（``POST /api/skills/package/preview``）：包里的
     * 条目名是不可信的，服务端那边有一层路径白名单（挡绝对路径、
     * ``..``、缓存目录、凭据文件名），前端这一层挡不住。
     *
     * 这个接口只读不写 —— 解出来的文件先进编辑区，用户确认之后才写进
     * 技能库。
     */
    async function importPackage(file) {
        if (!file) return;
        const s = store();
        if (!s) {
            STATE.error = '技能服务还没准备好。';
            render();
            return;
        }
        STATE.busy = true;
        STATE.error = '';
        render();
        try {
            const result = await s.previewPackage(file);
            const files = result.files || [];
            if (!files.length) {
                throw new Error('这个技能包里没有文件。');
            }
            STATE.files = files;
            STATE.activeFile = 'SKILL.md';
            const skillMd = files.find((item) => item.path === 'SKILL.md');
            if (skillMd) adoptFromSkillMd(skillMd.content);
            // 目录名从**包名**里拿 —— 导出时包就叫「<目录名>.zip」，
            // 那是原作者给技能起的名字，比任何猜测都准。
            //
            // 光看 SKILL.md 的 frontmatter 是不够的：那里的 ``name``
            // 是**显示名**，经常是中文（「批量重命名」），不能当目录名
            // 用。退而求其次用服务端建议的名字的话，那个名字多半是
            // 时间戳 —— 导回去会变成 ``skill-20261103-211818`` 这种
            // 谁也认不出来的目录。
            const fromFile = fileBaseName(file.name);
            if (fromFile && isValidDirName(fromFile) && !STATE.title.trim()) {
                STATE.title = fromFile;
            }
            if (!STATE.title.trim() && result.suggestedName) {
                STATE.title = result.suggestedName;
            }
        } catch (err) {
            STATE.error = err.message || '读取技能包失败';
        }
        STATE.busy = false;
        render();
    }

    async function save() {
        const s = store();
        if (!s) {
            STATE.error = '技能服务还没准备好。';
            render();
            return;
        }
        const skillMd = STATE.files.find((item) => item.path === 'SKILL.md');
        if (!skillMd || !skillMd.content.trim()) {
            STATE.error = '先选一个 Skill 文件夹或 SKILL.md 文件。';
            render();
            return;
        }
        const title = (STATE.title || '').trim();
        const displayName = (STATE.displayName || '').trim();
        if (!title && !displayName) {
            STATE.error = '给这个技能起个名字 —— 中文名或目录名至少填一个。';
            render();
            return;
        }
        const m = model();
        // The names that are already taken decide whether the directory
        // name collides — the server refuses to overwrite, so the clash
        // has to be resolved before the create call, not after.
        try {
            const existing = await s.list();
            STATE.knownNames = (existing || []).map((item) => item.name);
        } catch (_err) {
            STATE.knownNames = [];
        }
        // The directory name has to stay an English safe identifier. The
        // user may have typed one by hand; otherwise it is derived from
        // whichever name they gave — the Chinese one first, because a
        // Chinese title usually carries no ASCII at all and would
        // otherwise degrade into a timestamp.
        const source = title || displayName;
        const base = m
            ? m.slugify(source)
            : String(source).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
        const root = base || ('skill-' + Date.now().toString(36));
        const name = m
            ? m.uniqueName(root, STATE.knownNames)
            : root;
        // The name written into the SKILL.md frontmatter is the **display**
        // name — that is what the user reads in the skill list.
        const frontName = displayName || title;

        // An **imported** SKILL.md keeps its body — rewriting it would
        // throw away whatever the author wrote (entry, extra keys, the
        // whole text). Only the frontmatter's name / description are
        // synced with the fields the user may have edited.
        const files = STATE.files.map((file) => ({
            path: file.path,
            content: file.path === 'SKILL.md'
                ? (m
                    ? m.patchFrontmatter(file.content, frontName,
                        (STATE.description || '').trim())
                    : file.content)
                : file.content,
        }));
        STATE.busy = true;
        STATE.error = '';
        render();
        try {
            await s.create({
                name: name,
                description: (STATE.description || '').trim(),
                files: files,
                enabled: false,
                meta: {
                    display_name: displayName || title,
                },
            });
            close();
            toast('技能已导入。它还没有启用 —— 看过脚本后再启用。');
            if (typeof window.MagpieSkillCreator.onCreated === 'function') {
                window.MagpieSkillCreator.onCreated(name);
            }
        } catch (err) {
            STATE.busy = false;
            STATE.error = err.message;
            render();
        }
    }

    /* ── Events ─────────────────────────────────────────────────────── */

    function bind(root) {
        root.addEventListener('click', (event) => {
            if (event.target === root) { close(); return; }
            if (event.target.closest('[data-skd-close]')) { close(); return; }
            if (event.target.closest('[data-skd-save]')) { save(); return; }

            const file = event.target.closest('[data-skd-file]');
            if (file) {
                STATE.activeFile = file.dataset.skdFile;
                render();
                return;
            }
            if (event.target.closest('[data-skd-uploadmd]')) {
                const input = root.querySelector('[data-skd-mdinput]');
                if (input) input.click();
                return;
            }
            if (event.target.closest('[data-skd-importdir]')) {
                const input = root.querySelector('[data-skd-dirdinput]');
                if (input) input.click();
                return;
            }
            if (event.target.closest('[data-skd-importmd]')) {
                const input = root.querySelector('[data-skd-importmdinput]');
                if (input) input.click();
                return;
            }
            if (event.target.closest('[data-skd-importzip]')) {
                const input = root.querySelector('[data-skd-importzipinput]');
                if (input) input.click();
                return;
            }
        });

        root.addEventListener('input', (event) => {
            const map = {
                '[data-skd-title]': 'title',
                '[data-skd-displayname]': 'displayName',
                '[data-skd-desc]': 'description',
            };
            for (const selector in map) {
                const node = event.target.closest(selector);
                if (node) {
                    STATE[map[selector]] = node.value;
                    return;
                }
            }
            const content = event.target.closest('[data-skd-content]');
            if (content) {
                setActiveContent(content.value);
            }
        });

        root.addEventListener('change', (event) => {
            const md = event.target.closest('[data-skd-mdinput]');
            if (md && md.files && md.files[0]) {
                const file = md.files[0];
                const reader = new FileReader();
                reader.onload = () => {
                    setActiveContent(String(reader.result || ''));
                    render();
                };
                reader.readAsText(file, 'utf-8');
                return;
            }
            // 导入整个技能文件夹。
            const dir = event.target.closest('[data-skd-dirdinput]');
            if (dir && dir.files && dir.files.length) {
                importDirectory(dir.files).catch((err) => {
                    STATE.error = err.message || '导入失败';
                    render();
                });
                return;
            }
            // 导入单个 SKILL.md。
            const importMd = event.target.closest('[data-skd-importmdinput]');
            if (importMd && importMd.files && importMd.files[0]) {
                importSkillMd(importMd.files[0]).catch((err) => {
                    STATE.error = err.message || '导入失败';
                    render();
                });
                return;
            }
            // 导入一个 zip 技能包。
            const zipInput = event.target.closest('[data-skd-importzipinput]');
            if (zipInput && zipInput.files && zipInput.files[0]) {
                importPackage(zipInput.files[0]).catch((err) => {
                    STATE.error = err.message || '导入失败';
                    render();
                });
            }
        });

        // Enter imports, Escape closes — but only when the focus is not
        // inside the big content editor, where Enter is a newline.
        root.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.stopPropagation();
                close();
                return;
            }
            if (event.key === 'Enter' && !event.shiftKey) {
                const target = event.target.closest('[data-skd-content]');
                if (target) return;
                const tag = (event.target.tagName || '').toLowerCase();
                if (tag === 'button') return;
                event.preventDefault();
                save();
            }
        });
    }

    window.MagpieSkillCreator = {
        open: open,
        close: close,
        // The chat panel sets this so a new skill shows up in the list
        // without a full reload.
        onCreated: null,
    };
})(window);
