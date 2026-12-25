/**
 * MagpieSkillModel — 技能的**唯一**字段定义与序列化规则。
 *
 * ── 为什么有这一个文件 ──────────────────────────────────────────────
 *
 * 技能以前有三套界面各写一遍字段：
 *
 *   skill-manager.js   编辑已有技能（只有 4 个字段）
 *   skill-creator.js   9 步创建向导（9 个字段）
 *   skill-picker.js    只读浏览（1 个字段）
 *
 * 结果是同一件事有三个真相：
 *
 *   - **描述不一致**：创建向导把描述写进 SKILL.md 的 frontmatter，
 *     管理窗口只写数据库 —— 两边会长出不同的描述。
 *   - **元数据割裂**：「使用场景 / 如何使用 / 输出内容 / 类型 / 封面」
 *     在库里存着，但管理窗口改不了，技能面板也从不按类型过滤 ——
 *     等于死数据。
 *   - **改一个字段要改三处**，三处慢慢漂移。
 *
 * 这个文件把「一个技能有哪些字段、字段怎么落盘」收敛到一处：
 * manager 与 creator 都从这里取 schema、共用同一份序列化函数。
 *
 * ── 落盘规则 ────────────────────────────────────────────────────────
 *
 * 一个技能有两个存储位置：
 *
 *   1. **技能目录**（``<lib>/skills/<name>/``）—— 文件本体。SKILL.md
 *      是权威来源：正文、说明章节都在这里。
 *   2. **数据库**（``skills`` 表）—— 展示元信息。类型 / 封面 / 收藏 /
 *      启用 / 显示名 / 描述 的索引。
 *
 * 本模块保证两者**同步**：描述写进 frontmatter，说明章节写进 SKILL.md
 * 正文，数据库里存一份同样的值供列表读取。
 *
 * 它不碰 DOM —— 纯函数，好测。
 */
(function (window) {
    'use strict';

    /* ── 字段 schema ──────────────────────────────────────────────── */

    /**
     * 技能的类型。跟图库已有的媒体种类对齐。
     */
    const KINDS = ['通用', '图片', '视频', '音频', '文本'];

    /**
     * 技能的字段定义 —— **唯一**的一份。
     *
     * ``key``    存在 draft / meta 里的键名
     * ``label``  界面上的标签
     * ``type``   text | textarea | slug | chips | image
     * ``hint``   字段下方的说明
     * ``group``  哪个分区（basic / usage）
     */
    const FIELDS = [
        {
            key: 'displayName',
            label: '中文名',
            type: 'text',
            group: 'basic',
            hint: '技能列表里显示的名字。可以写中文。',
        },
        {
            key: 'dirName',
            label: '目录名',
            type: 'slug',
            group: 'basic',
            hint: '磁盘上的目录名。只能是英文、数字、下划线、连字符。',
        },
        {
            key: 'description',
            label: '一句话描述',
            type: 'text',
            group: 'basic',
            hint: '出现在技能列表里 —— 模型靠它判断要不要用这个技能。',
        },
        {
            key: 'kind',
            label: '类型',
            type: 'chips',
            group: 'basic',
            options: KINDS,
            hint: '只影响技能在列表里的归类，不影响它能做什么。',
        },
        {
            key: 'cover',
            label: '封面',
            type: 'image',
            group: 'basic',
            hint: '显示在技能卡片上。不传就用技能名的首字。',
        },
        {
            key: 'scenario',
            label: '使用场景',
            type: 'textarea',
            group: 'usage',
            hint: '用户什么时候会需要这个技能。',
        },
        {
            key: 'usage',
            label: '如何使用',
            type: 'textarea',
            group: 'usage',
            hint: '用户要提供什么信息。',
        },
        {
            key: 'output',
            label: '输出内容',
            type: 'textarea',
            group: 'usage',
            hint: '用户用完之后得到的产物。',
        },
    ];

    /** 分区的定义（管理窗口里的 tab）。 */
    const GROUPS = [
        { id: 'basic', label: '基本信息' },
        { id: 'usage', label: '使用说明' },
        { id: 'files', label: '文件' },
        { id: 'run', label: '试运行' },
    ];

    /** 说明章节的标题 —— SKILL.md 里这三节与 meta 字段一一对应。 */
    const SECTION_TITLES = {
        scenario: '使用场景',
        usage: '如何使用',
        output: '输出内容',
    };

    /**
     * 正文模板 —— 新建技能时的起手式。
     *
     * 它照抄 99AI 的技能写法：**写给模型看**，说清楚什么时候适用、
     * 要什么输入、怎么做、产出什么，而不是营销文案。
     */
    const TEMPLATE = [
        ['# 做什么', '（一句话说明用途）例：把一句故事想法做成一条短剧成片'],
        ['# 什么输入', '（最少提供什么）例：一句想法，可选画风、时长、主角设定'],
        ['# 怎么', '（写你在意的环节和要求，不用写全）例：脚本反转多，画风固定成治愈'],
        ['# 产出什么', '（最终交付什么）例：成片，脚本和分镜'],
        ['# 什么时候问你', '（什么情况下停下问你）例：拿不准素材或风格时问一次，其余自己定'],
    ];

    /* ── 名称 ──────────────────────────────────────────────────────── */

    /**
     * 目录名的合法字符。
     *
     * 服务端 ``manifest.NAME_RE`` 要求 ``^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$``
     * —— 目录名同时是路径，绝不能让它逃出技能目录。
     */
    const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

    /** 目录名是否合法。 */
    function isValidDirName(value) {
        return NAME_RE.test(String(value || ''));
    }

    /**
     * 把一段文字变成一个可用的目录名。
     *
     * 中文标题没有 ASCII 可用，所以过滤后可能什么都不剩 —— 调用方要
     * 自己给个兜底。
     */
    function slugify(text) {
        return String(text || '')
            .trim()
            .toLowerCase()
            // 不是字母、数字、连字符或下划线的都换成连字符。
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/-+/g, '-')
            .replace(/^[-_]+/, '')
            .replace(/[-_]+$/, '')
            // 服务端拒绝超过 64 字符的名字。
            .slice(0, 64)
            .replace(/[-_]+$/, '');
    }

    /**
     * 一个还没被占用的目录名。
     *
     * 服务端**绝不覆盖**已有的技能，所以名字撞车必须在发请求之前就
     * 解决 —— 否则用户填的名字已经存在时，创建会失败，而且看不出
     * 到底哪里出了问题。
     */
    function uniqueName(base, taken) {
        const used = new Set((taken || []).map((item) => String(item)));
        const root = base || ('skill-' + Date.now().toString(36));
        if (!used.has(root)) return root;
        for (let suffix = 2; suffix < 200; suffix += 1) {
            // 后缀也要算进 64 字符的上限里。
            const candidate = root.slice(0, 64 - String(suffix).length - 1) + '-' + suffix;
            if (!used.has(candidate)) return candidate;
        }
        return 'skill-' + Date.now().toString(36);
    }

    /* ── SKILL.md 的解析 ───────────────────────────────────────────── */

    /**
     * 读 frontmatter。
     *
     * 返回 ``{ name, description, entry }`` —— 没有 frontmatter 时返回
     * 空串。
     */
    function parseFrontmatter(markdown) {
        const match = /^---\s*\n([\s\S]*?)\n---/.exec(String(markdown || ''));
        const result = { name: '', description: '', entry: '' };
        if (!match) return result;
        match[1].split('\n').forEach((line) => {
            const index = line.indexOf(':');
            if (index < 0) return;
            const key = line.slice(0, index).trim();
            const value = line.slice(index + 1).trim().replace(/^["']|["']$/g, '');
            if (key === 'name' && !result.name) result.name = value;
            if (key === 'description' && !result.description) result.description = value;
            if (key === 'entry' && !result.entry) result.entry = value;
        });
        return result;
    }

    /**
     * 把 frontmatter 的 name / description 改成给定的值。
     *
     * **正文一个字都不动** —— 导入的技能正文是作者写的，不能改。没有
     * frontmatter 的文件会被补上一个。
     */
    function patchFrontmatter(markdown, name, description) {
        const text = String(markdown || '');
        const match = /^(---\s*\n)([\s\S]*?)(\n---)/.exec(text);
        if (!match) {
            const head = [
                '---',
                'name: ' + name,
                'description: ' + (description || name),
                '---',
                '',
            ].join('\n');
            return head + text;
        }
        let block = match[2];
        const setKey = (key, value) => {
            const line = new RegExp('^' + key + ':.*$', 'm');
            if (line.test(block)) {
                block = block.replace(line, key + ': ' + value);
            } else {
                block = block + '\n' + key + ': ' + value;
            }
        };
        setKey('name', name);
        setKey('description', description || name);
        return match[1] + block + match[3] + text.slice(match[0].length);
    }

    /**
     * 说明章节的标题别名。
     *
     * 匹配规则是**标题完全相等**（忽略大小写），不要求层级。
     *
     * 为什么不用「包含」匹配：正文模板里有一节叫 ``# 什么输入``。
     * 包含匹配会把它当成「如何使用」章节 —— 读取时只是显示得怪一点，
     * 但**写入**时会把这一节整个删掉，用户写好的模板就没了。
     *
     * 相等匹配同时避开了 ``# 产出什么``（不等于 ``产出``）。
     */
    const SECTION_ALIASES = {
        scenario: ['使用场景', '应用场景', '场景', 'scenario', 'when to use'],
        usage: ['如何使用', '使用方法', '用法', 'usage', 'how to use'],
        output: ['输出内容', '产出', '输出', 'output', 'deliverable'],
    };

    /**
     * 一行是不是说明章节的标题。
     *
     * @param {string} line 原始行
     * @returns {string} section 的 key，不是标题就返回空串
     */
    function matchSectionHeading(line) {
        const heading = /^(#{1,4})\s*(.+?)\s*$/.exec(line);
        if (!heading) return '';
        const title = heading[2].trim().toLowerCase();
        for (const key of Object.keys(SECTION_ALIASES)) {
            if (SECTION_ALIASES[key].some((word) => title === word.toLowerCase())) {
                return key;
            }
        }
        return '';
    }

    /**
     * 从正文里挑出「使用场景 / 如何使用 / 输出内容」三节。
     *
     * 导入的技能很可能就是英文写的，所以别名里带了英文。
     */
    function parseSections(markdown) {
        const result = { scenario: '', usage: '', output: '' };
        const body = String(markdown || '').replace(/^---\s*\n[\s\S]*?\n---\s*/, '');
        const lines = body.split('\n');
        let current = '';
        let buffer = [];
        const flush = () => {
            if (!current) return;
            const text = buffer.join('\n').trim();
            if (text) result[current] = text;
            current = '';
            buffer = [];
        };
        lines.forEach((line) => {
            const hit = matchSectionHeading(line);
            if (hit) {
                flush();
                current = hit;
                return;
            }
            if (current) buffer.push(line);
        });
        flush();
        return result;
    }

    /**
     * 把正文按说明章节切开。
     *
     * 返回 ``{ head, sections }``：
     *
     *   - ``head``    第一个说明章节**之前**的正文
     *   - ``sections`` 每个说明章节的原始内容（没出现过的键是空串）
     */
    function splitSections(body) {
        const lines = String(body || '').split('\n');
        const head = [];
        const sections = { scenario: '', usage: '', output: '' };
        let current = '';
        let buffer = [];
        const flush = () => {
            if (!current) return;
            sections[current] = buffer.join('\n').trim();
            current = '';
            buffer = [];
        };
        lines.forEach((line) => {
            const hit = matchSectionHeading(line);
            if (hit) {
                flush();
                current = hit;
                return;
            }
            if (current) {
                buffer.push(line);
                return;
            }
            head.push(line);
        });
        flush();
        return { head: head.join('\n'), sections: sections };
    }

    /**
     * 把三节说明写回正文。
     *
     * 已经是 SKILL.md 正文的一部分 —— 改的是同一份东西，所以这里
     * 做的是「就地替换」而不是「再追加一段」：重复追加会让 SKILL.md
     * 里出现两个「## 使用场景」，模型读到会困惑。
     *
     * **默认空字段不删章节**：某个说明字段留空时，正文里原有的那一节
     * 原样保留。只有字段里真的有新内容时才替换 —— 否则用户在「使用
     * 说明」里没动过的字段会在保存时把正文洗掉。
     *
     * ``prune=true`` 时反过来：留空表示**用户主动清空**，那一节要
     * 真的从正文里删掉。导入的技能用默认行为（保住作者写的正文），
     * 用户在管理窗口里编辑时用 prune（他清空就是想删掉）。
     */
    function applySections(body, sections, prune) {
        const split = splitSections(body);
        const out = {};
        Object.keys(SECTION_TITLES).forEach((key) => {
            const value = String((sections || {})[key] || '').trim();
            out[key] = prune ? value : (value || split.sections[key]);
        });

        const head = split.head.replace(/\s+$/, '');
        const tail = [];
        Object.keys(SECTION_TITLES).forEach((key) => {
            const value = out[key];
            if (!value) return;
            tail.push('## ' + SECTION_TITLES[key], '', value, '');
        });
        if (!tail.length) return head ? head + '\n' : '';
        return (head ? head + '\n\n' : '') + tail.join('\n');
    }

    /* ── 草稿 ──────────────────────────────────────────────────────── */

    /** 新建一个空的技能草稿。 */
    function emptyDraft() {
        return {
            displayName: '',
            dirName: '',
            description: '',
            kind: '通用',
            cover: '',
            scenario: '',
            usage: '',
            output: '',
            // 用户在文件区编辑的那份 SKILL.md。``files`` 里也有一份
            // SKILL.md —— 两者是同一个东西的两种表示：``skillMd`` 是
            // 编辑器的内容，``files`` 是落盘时的文件清单。保存时
            // ``skillMd`` 会被写回 ``files`` 里那一份。
            skillMd: defaultContent(),
            files: [{ path: 'SKILL.md', content: defaultContent() }],
        };
    }

    /** 正文模板 —— 新建技能时的起手式。 */
    function defaultContent() {
        return [
            '# 做什么',
            '',
            '（一句话说明这个技能做什么）',
            '',
            '# 什么输入',
            '',
            '（用户最少要提供什么）',
            '',
            '# 怎么',
            '',
            '（你在意的环节和要求）',
            '',
            '# 产出什么',
            '',
            '（最终交付什么）',
            '',
        ].join('\n');
    }

    /**
     * 把草稿组装成一份 SKILL.md。
     *
     * 这是**唯一**的组装入口：新建技能、AI 草稿、保存编辑都走它，
     * 所以三处产出的 SKILL.md 结构完全一致。
     *
     * ``draft.skillMd`` 是用户在文件区里编辑的那份 SKILL.md（可以
     * 是空串）。frontmatter 会被**重新写**成当前的名称与描述，说明
     * 章节会被**就地替换**成当前的三个字段 —— 正文里其它内容
     * （模板、脚本说明、作者写的段落）一个字都不动。
     *
     * frontmatter 里**其它**的键（``entry:``、``tools:`` 等）会被
     * 保留 —— 那是技能作者自己的东西，重建 frontmatter 时不该抹掉。
     *
     * @param {object} draft  草稿
     * @param {boolean} prune  清空的说明字段是否要真的从正文里删掉
     * @returns {string} 完整的 SKILL.md
     */
    function buildSkillMd(draft, prune) {
        const d = draft || {};
        const title = String(d.displayName || '').trim()
            || String(d.dirName || '').trim()
            || '未命名技能';
        const description = String(d.description || '').trim();

        // 用户编辑的那份：先剥掉旧 frontmatter，剩下的就是正文。
        const raw = String(d.skillMd || '');
        const withoutFront = raw.replace(/^---\s*\n[\s\S]*?\n---\s*/, '');

        const body = applySections(withoutFront, {
            scenario: String(d.scenario || ''),
            usage: String(d.usage || ''),
            output: String(d.output || ''),
        }, prune);

        // frontmatter：**只改** name / description 两个键，其余原样
        // 留下。作者自己写的 ``entry:``、``tools:`` 之类的键不该被
        // 重建时抹掉。
        const front = buildFrontmatter(raw, title, description || title);
        return front + '\n' + (body || '') + '\n';
    }

    /**
     * 用新的 name / description 重建一段 frontmatter。
     *
     * 只**替换**这两个键 —— 其余的键（``entry:``、``tools:`` …）
     * 原样保留。没有 frontmatter 时补一个。
     *
     * @param {string} markdown  原来的 SKILL.md（可能没有 frontmatter）
     * @param {string} name      新的 name
     * @param {string} description 新的 description
     * @returns {string} 以 ``---`` 开头、以 ``---`` 结尾的 frontmatter
     */
    function buildFrontmatter(markdown, name, description) {
        const text = String(markdown || '');
        const match = /^(---\s*\n)([\s\S]*?)(\n---)/.exec(text);
        if (!match) {
            return ['---', 'name: ' + name, 'description: ' + description, '---'].join('\n');
        }
        let block = match[2];
        const setKey = (key, value) => {
            const line = new RegExp('^' + key + ':.*$', 'm');
            if (line.test(block)) {
                block = block.replace(line, key + ': ' + value);
            } else {
                block = block + '\n' + key + ': ' + value;
            }
        };
        setKey('name', name);
        setKey('description', description);
        return '---\n' + block + '\n---';
    }

    /**
     * 从服务端返回的技能清单项里，读出一份草稿。
     *
     * ``skill`` 是 ``/api/skills`` 的列表项，``files`` 是
     * ``/api/skills/{name}`` 的详情。两者都缺也不致命 —— 缺的部分
     * 退回空串。
     */
    function draftFromSkill(skill, files) {
        const meta = skill || {};
        const list = files || [];
        const skillMd = list.find((file) => file.path === 'SKILL.md');
        const raw = skillMd ? String(skillMd.content || '') : '';
        // 说明章节以正文为准（正文是权威），正文里没有才用数据库的值。
        const sections = parseSections(raw);
        const front = parseFrontmatter(raw);
        return {
            // 显示名有三级优先：用户显式设的 → frontmatter 里一个**和
            // 目录名不同**的 title → 空。
            //
            // 第二条以前是无条件兜底 ``meta.title``，而 title 在
            // frontmatter 没写 name 时就等于目录名 —— 于是两个名字框
            // 都显示英文，用户只能删掉字才知道改的是哪个。
            displayName: meta.displayName
                || (front.name && front.name !== meta.name ? front.name : '')
                || '',
            dirName: meta.name || '',
            // 描述以 **SKILL.md 的 frontmatter** 为准 —— 那是权威来源。
            // 数据库里的值只是索引，可能比文件旧（技能是在别处改的、
            // 或者入库时 frontmatter 还没写）。
            //
            // 服务端的 ``list_skills`` 也是这个优先级（frontmatter 优
            // 先于数据库），两边不一致会让列表显示的描述和文件里写的
            // 对不上。
            description: front.description || meta.description || '',
            kind: meta.kind || '通用',
            cover: meta.cover || '',
            scenario: sections.scenario || meta.scenario || '',
            usage: sections.usage || meta.usage || '',
            output: sections.output || meta.output || '',
            // 编辑器里显示的那份 SKILL.md —— **完整**的，带
            // frontmatter。用户可以直接改 frontmatter 里的东西。
            skillMd: raw,
            files: list.map((file) => ({
                path: file.path,
                content: file.content || '',
            })),
        };
    }

    /**
     * 草稿 → 发给服务端的 meta。
     *
     * 默认只带**有值的**键 —— 服务端把「键缺失」当成「不改动」，带上
     * 空串会把已有的东西抹掉。
     *
     * ``complete=true`` 时**所有**键都带上（空的也带）。这是「用户要
     * 清空某个字段」时需要的形状：服务端只认「键在不在」，所以清空
     * 必须显式送一个空串过去，键缺席反而是「别动它」。
     */
    function draftToMeta(draft, complete) {
        const d = draft || {};
        const meta = {};
        const put = (key, value) => {
            const text = String(value == null ? '' : value).trim();
            if (text || complete) meta[key] = text;
        };
        put('display_name', d.displayName);
        put('scenario', d.scenario);
        put('usage', d.usage);
        put('output', d.output);
        put('kind', d.kind);
        put('cover', d.cover);
        return meta;
    }

    /**
     * 草稿 → 落盘的文件清单。
     *
     * ``draft.files`` 里有一份 SKILL.md，``draft.skillMd`` 是编辑器里
     * 那一份 —— 它们是同一个东西的两种表示。保存时以编辑器那份为准，
     * 把它写回清单里对应的 SKILL.md。
     *
     * SKILL.md 的正文由 ``buildSkillMd`` 组装（frontmatter + 三个说明
     * 章节），所以这里不再直接用 ``draft.skillMd`` —— 否则 frontmatter
     * 里的 name / description 会和界面上填的脱节。
     */
    function draftToFiles(draft, prune) {
        const d = draft || {};
        const files = (d.files || []).map((file) => ({
            path: file.path,
            content: file.content || '',
        }));
        const content = buildSkillMd(d, prune);
        const skillMd = files.find((file) => file.path === 'SKILL.md');
        if (skillMd) {
            skillMd.content = content;
        } else {
            files.unshift({ path: 'SKILL.md', content: content });
        }
        return files;
    }

    /* ── 展示辅助 ──────────────────────────────────────────────────── */

    /** 技能在界面上显示的名字。 */
    function label(skill) {
        if (!skill) return '';
        return skill.displayName || skill.title || skill.name || '';
    }

    /** 没有封面时显示的首字。 */
    function initial(skill) {
        const text = String(label(skill) || '?').trim();
        return text.charAt(0) || '?';
    }

    window.MagpieSkillModel = {
        KINDS: KINDS,
        FIELDS: FIELDS,
        GROUPS: GROUPS,
        SECTION_TITLES: SECTION_TITLES,
        TEMPLATE: TEMPLATE,

        isValidDirName: isValidDirName,
        slugify: slugify,
        uniqueName: uniqueName,

        parseFrontmatter: parseFrontmatter,
        patchFrontmatter: patchFrontmatter,
        parseSections: parseSections,
        applySections: applySections,

        emptyDraft: emptyDraft,
        defaultContent: defaultContent,
        buildSkillMd: buildSkillMd,
        buildFrontmatter: buildFrontmatter,
        draftFromSkill: draftFromSkill,
        draftToMeta: draftToMeta,
        draftToFiles: draftToFiles,

        label: label,
        initial: initial,
    };
})(window);
