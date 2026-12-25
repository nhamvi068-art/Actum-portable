/* ═══════════════════════════════════════════════════════════════════
   Magpie — Static Model Catalogue
   1:1 port of OpenTu ``constants/model-config.ts`` + ``utils/model-sort.ts``.

   The 获取模型 dialog uses this catalogue for two things:
     1. 「选中推荐模型」 — a discovered model is recommended when its id
        exists in the built-in catalogue (OpenTu ``getStaticModelConfig``).
     2. Row ordering — models are sorted by OpenTu's display-priority
        waterfall (``sortModelsByDisplayPriority``) rather than by name.
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    // ── Built-in recommendation scores ─────────────────────────────────
    //
    // OpenTu ``BUILT_IN_MODEL_RECOMMENDATION_SCORES`` — a higher score sorts
    // earlier and marks the model as recommended.
    const BUILT_IN_MODEL_RECOMMENDATION_SCORES = {
        'gpt-5.6-sol': 109,
        'gpt-5.6-terra': 108,
        'gpt-5.6-luna': 107,
        'deepseek-v4-pro': 106,
        'deepseek-v4-flash': 105,
        'deepseek-v4-flash-0731': 104,
        'deepseek-v4.1-flash-1017': 103,
        'deepseek-v4.1-flash': 102,
        'gpt-5.5': 99,
        'claude-opus-4-6': 98,
        'gpt-5.4': 97,
        'gpt-5-pro': 96,
        'grok-4': 95,
        'deepseek-v3.2': 94,
        'deepseek-v3': 93,
        'grok-4.2': 92,
        'doubao-seed-1-6-thinking-250715': 91,
        'gpt-5.2': 90,
        'gpt-5.1': 89,
        'gpt-5-chat-latest': 88,
        'gemini-2.5-pro-all': 87,
        'claude-sonnet-4-5-20250929-thinking': 86,
        'gemini-3.1-pro-preview-thinking': 85,
        'claude-opus-4-5-20251101': 84,
        'gpt-5.4-mini': 83,
        'gemini-3.1-pro-preview': 82,
        'gemini-3-pro-preview-thinking': 81,
        'deepseek-v3.2-thinking': 80,
        'gemini-3-pro-preview': 79,
        'claude-sonnet-4-5-20250929': 78,
        'deepseek-r1': 77,
        'claude-sonnet-4-6': 76,
        'gemini-3-pro-image-preview-async': 98,
        'gemini-3-pro-image-preview-2k-async': 97,
        'gemini-2.5-flash-image-vip': 96,
        'gpt-image-2-vip': 96,
        'gpt-image-2': 95,
        'gpt-image-2.5-sunburst': 99,
        'gpt-image-2.5-flare': 98,
        'gpt-image-2.6-1k': 92,
        'gpt-image-2.6-flare': 91,
        'gpt-image-2.6-sunburst': 91,
        'gpt-image-2.6': 90,
        'gemini-2.5-flash-image': 95,
        'doubao-seedream-4-0-250828': 94,
        'gemini-3.1-flash-image-preview': 93,
        'gemini-3-pro-image-preview': 92,
        'gemini-3-pro-image-preview-vip': 90,
        'gemini-3-pro-image-preview-2k-vip': 89,
        'gpt-4o-image': -999,
        'qwen-image-2.0': 86,
        'gemini-3-pro-image-preview-2k': 85,
        'gemini-3-pro-image-preview-4k-vip': 84,
        'gemini-3.1-flash-image-preview-4k': 83,
        'gemini-3.1-flash-image-preview-2k': 82,
        'gemini-3-pro-image-preview-4k-async': 45,
        'doubao-seedream-4-5-251128': 44,
        'seedream-v4': 43,
        'gemini-3-pro-image-preview-4k': 41,
        'doubao-seedance-2-0-260128': 101,
        'doubao-seedance-2-0-fast-260128': 100,
        'doubao-seedance-2-0-mini-260615': 99,
        'seedance-1.5-pro': 97,
        'seedance-1.0-pro': 96,
        'seedance-1.0-pro-fast': 95,
        'seedance-1.0-lite': 94,
        'happyhorse-1.0-i2v': 89,
        'happyhorse-1.0-r2v': 88,
        'happyhorse-1.0-t2v': 87,
        'happyhorse-1.0-video-edit': 86,
        'veo3.1': 93,
        'omni-flash': 93,
        'omni-flash-components': 48,
        'veo3-fast-frames': 92,
        'veo3-pro': 91,
        'veo3-fast': 83,
        'veo3.1-4k': 82,
        'sora-2': 60,
        'sora-2-pro': 59,
        'sora-2-4s': 58,
        'sora-2-8s': 57,
        'sora-2-12s': 56,
        'sora-2-15s': 55,
        'kling-video-o1': 54,
        'kling-video-o1-edit': 53,
        'veo3-pro-frames': 52,
        'veo3-frames': 51,
        'veo3.1-pro': 50,
        'veo3.1-pro-4k': 49,
        'veo3.1-components': 48,
        'veo3.1-components-4k': 47,
    };

    // ── The catalogue ──────────────────────────────────────────────────
    //
    // Every built-in model, keyed by its API id.
    const MODEL_CATALOG = {
        'gemini-3-pro-image-preview-vip': { id: 'gemini-3-pro-image-preview-vip', label: 'gemini-3-pro-image-preview-vip (nano-banana-pro-vip)', shortLabel: 'nano-banana-pro-vip', shortCode: 'nbpv', description: '最新 Gemini 3 Pro 图片模型（VIP）', type: 'image', vendor: 'google', isVip: true, recommendedScore: 90 },
        'gemini-3-pro-image-preview-2k-vip': { id: 'gemini-3-pro-image-preview-2k-vip', label: 'gemini-3-pro-image-preview-2k-vip (nano-banana-pro-2k-vip)', shortLabel: 'nano-banana-pro-2k-vip', shortCode: 'nbp2kv', description: '2K 高清图片模型（VIP）', type: 'image', vendor: 'google', isVip: true, recommendedScore: 89 },
        'gemini-3-pro-image-preview-4k-vip': { id: 'gemini-3-pro-image-preview-4k-vip', label: 'gemini-3-pro-image-preview-4k-vip (nano-banana-pro-4k-vip)', shortLabel: 'nano-banana-pro-4k-vip', shortCode: 'nbp4kv', description: '4K 超高清图片模型（VIP）', type: 'image', vendor: 'google', isVip: true, recommendedScore: 84 },
        'gemini-2.5-flash-image-vip': { id: 'gemini-2.5-flash-image-vip', label: 'gemini-2.5-flash-image-vip (nano-banana-vip)', shortLabel: 'nano-banana-vip', shortCode: 'nbv', description: '快速图片生成模型（VIP）', type: 'image', vendor: 'google', isVip: true, recommendedScore: 96 },
        'gemini-nano-banana-3': { id: 'gemini-nano-banana-3', label: 'Gemini Nano Banana 3', shortLabel: 'Nano Banana 3', shortCode: 'nb3', description: '文生图与参考图编辑，支持 1K 至 8K 和最多 14 张参考图', type: 'image', vendor: 'google', tags: ['new'] },
        'gemini-nano-banana-2.1': { id: 'gemini-nano-banana-2.1', label: 'gemini-nano-banana-2.1 (nano-banana-2.1)', shortLabel: 'nano-banana-2.1', shortCode: 'nb21', description: 'Gemini Nano Banana 2.1 图片模型（1K/2K/4K）', type: 'image', vendor: 'google', tags: ['new', 'nano-banana-2.1'] },
        'gemini-3.1-flash-image-preview': { id: 'gemini-3.1-flash-image-preview', label: 'gemini-3.1-flash-image-preview (nano-banana-2)', shortLabel: 'nano-banana-2', shortCode: 'nb2', description: 'Gemini 3.1 Flash 图片模型', type: 'image', vendor: 'google', tags: ['new'], recommendedScore: 93 },
        'gemini-3.1-flash-image-preview-2k': { id: 'gemini-3.1-flash-image-preview-2k', label: 'gemini-3.1-flash-image-preview-2k (nano-banana-2-2k)', shortLabel: 'nano-banana-2-2k', shortCode: 'nb22k', description: 'Gemini 3.1 Flash 图片模型（2K）', type: 'image', vendor: 'google', tags: ['new'], recommendedScore: 82 },
        'gemini-3.1-flash-image-preview-4k': { id: 'gemini-3.1-flash-image-preview-4k', label: 'gemini-3.1-flash-image-preview-4k (nano-banana-2-4k)', shortLabel: 'nano-banana-2-4k', shortCode: 'nb24k', description: 'Gemini 3.1 Flash 图片模型（4K）', type: 'image', vendor: 'google', tags: ['new'], recommendedScore: 83 },
        'mj-imagine': { id: 'mj-imagine', label: 'midjourney imagine', shortLabel: 'midjourney', shortCode: 'mj', description: 'Midjourney 异步图片生成模型（# 参数）', type: 'image', vendor: 'midjourney' },
        'gpt-image-2-vip': { id: 'gpt-image-2-vip', label: 'gpt-image-2-vip', shortCode: 'gpt2v', description: 'OpenAI GPT Image 2 VIP 图片生成模型', type: 'image', vendor: 'openai', isVip: true, tags: ['new'], recommendedScore: 96 },
        'gpt-image-2': { id: 'gpt-image-2', label: 'gpt-image-2', shortCode: 'gpt2', description: 'OpenAI GPT Image 2 图片生成模型', type: 'image', vendor: 'openai', tags: ['new'], recommendedScore: 95 },
        'gpt-image-2.5-1k': { id: 'gpt-image-2.5-1k', label: 'gpt-image-2.5-1k', shortCode: 'gpt251k', description: 'OpenAI GPT Image 2.5 1K 图片生成模型', type: 'image', vendor: 'openai', tags: ['new'] },
        'gpt-image-2.5': { id: 'gpt-image-2.5', label: 'gpt-image-2.5', shortCode: 'gpt25', description: 'OpenAI GPT Image 2.5 图片生成模型', type: 'image', vendor: 'openai', tags: ['new'] },
        'gpt-image-2.5-vip': { id: 'gpt-image-2.5-vip', label: 'gpt-image-2.5-vip', shortCode: 'gpt25v', description: 'OpenAI GPT Image 2.5 VIP 图片生成模型', type: 'image', vendor: 'openai', isVip: true, tags: ['new'] },
        'gpt-image-2.5-sunburst': { id: 'gpt-image-2.5-sunburst', label: 'gpt-image-2.5-sunburst', shortLabel: 'GPT Image 2.5 Sunburst', shortCode: 'gpt25s', description: 'OpenAI 最高能力的图片生成与精细编辑模型', type: 'image', vendor: 'openai', tags: ['new'], recommendedScore: 99 },
        'gpt-image-2.5-flare': { id: 'gpt-image-2.5-flare', label: 'gpt-image-2.5-flare', shortLabel: 'GPT Image 2.5 Flare', shortCode: 'gpt25f', description: 'OpenAI 高质量、高速度的日常图片生成模型', type: 'image', vendor: 'openai', tags: ['new'], recommendedScore: 98 },
        'gpt-image-2.6': { id: 'gpt-image-2.6', label: 'gpt-image-2.6', shortLabel: 'GPT Image 2.6', shortCode: 'gpt26', description: 'Tuzi GPT Image 2.6 图片模型；输出格式和编辑能力以所选渠道为准。', type: 'image', vendor: 'openai', tags: ['new'] },
        'gpt-image-2.6-1k': { id: 'gpt-image-2.6-1k', label: 'gpt-image-2.6-1k', shortCode: 'gpt261k', description: 'Tuzi 图像生成渠道；提示词写“生成 GIF 图”可生成动图。保留实际输出尺寸，1k 不代表固定 1024×1024。', type: 'image', vendor: 'openai', tags: ['new'] },
        'gpt-image-2.6-flare': { id: 'gpt-image-2.6-flare', label: 'gpt-image-2.6-flare', shortLabel: 'GPT Image 2.6 Flare', shortCode: 'gpt26f', description: 'Tuzi 图片生成与编辑模型；default 分组可通过提示词或参数请求 GIF，SVG 需官方 / 官方优惠分组。', type: 'image', vendor: 'openai', tags: ['new'] },
        'gpt-image-2.6-sunburst': { id: 'gpt-image-2.6-sunburst', label: 'gpt-image-2.6-sunburst', shortLabel: 'GPT Image 2.6 Sunburst', shortCode: 'gpt26s', description: 'Tuzi 图片生成与编辑模型；default 分组可通过提示词或参数请求 GIF，SVG 需官方 / 官方优惠分组。', type: 'image', vendor: 'openai', tags: ['new'] },
        'bfl-flux-2-pro': { id: 'bfl-flux-2-pro', label: 'Flux 2 Pro', shortLabel: 'flux-2-pro', shortCode: 'f2p', description: 'Flux 2 Pro 高质量图片生成', type: 'image', vendor: 'black-forest-labs' },
        'bfl-flux-2-max': { id: 'bfl-flux-2-max', label: 'Flux 2 Max', shortLabel: 'flux-2-max', shortCode: 'f2m', description: 'Flux 2 Max 最高质量图片生成', type: 'image', vendor: 'black-forest-labs' },
        'bfl-flux-2-flex': { id: 'bfl-flux-2-flex', label: 'Flux 2 Flex', shortLabel: 'flux-2-flex', shortCode: 'f2f', description: 'Flux 2 Flex 灵活图片生成', type: 'image', vendor: 'black-forest-labs' },
        'flux-3-image': { id: 'flux-3-image', label: 'Flux 3 Image', shortLabel: 'Flux 3 Image', shortCode: 'f3i', description: 'Flux 3 图片生成', type: 'image', vendor: 'black-forest-labs', tags: ['new'] },
        'gemini-3-pro-image-preview': { id: 'gemini-3-pro-image-preview', label: 'gemini-3-pro-image-preview (nano-banana-pro)', shortLabel: 'nano-banana-pro', shortCode: 'nbp', description: 'Gemini 3 Pro 图片模型', type: 'image', vendor: 'google', recommendedScore: 92 },
        'gemini-2.5-flash-image': { id: 'gemini-2.5-flash-image', label: 'gemini-2.5-flash-image (nano-banana)', shortLabel: 'nano-banana', shortCode: 'nb', description: '快速图片生成模型', type: 'image', vendor: 'google', recommendedScore: 95 },
        'gemini-3-pro-image-preview-hd': { id: 'gemini-3-pro-image-preview-hd', label: 'gemini-3-pro-image-preview-hd (nano-banana-pro-hd)', shortLabel: 'nano-banana-pro-hd', shortCode: 'nbphd', description: 'HD 高清图片模型', type: 'image', vendor: 'google' },
        'gemini-3-pro-image-preview-2k': { id: 'gemini-3-pro-image-preview-2k', label: 'gemini-3-pro-image-preview-2k (nano-banana-pro-2k)', shortLabel: 'nano-banana-pro-2k', shortCode: 'nbp2k', description: '2K 高清图片模型', type: 'image', vendor: 'google', recommendedScore: 85 },
        'gemini-3-pro-image-preview-4k': { id: 'gemini-3-pro-image-preview-4k', label: 'gemini-3-pro-image-preview-4k (nano-banana-pro-4k)', shortLabel: 'nano-banana-pro-4k', shortCode: 'nbp4k', description: '4K 超高清图片模型', type: 'image', vendor: 'google', recommendedScore: 41 },
        'gemini-3-pro-image-preview-async': { id: 'gemini-3-pro-image-preview-async', label: 'gemini-3-pro-image-preview-async (1k 异步)', shortLabel: 'nbp-async', shortCode: 'nbpa', description: '异步 1K 图片生成（轮询获取结果）', type: 'image', vendor: 'google', recommendedScore: 98 },
        'gemini-3-pro-image-preview-2k-async': { id: 'gemini-3-pro-image-preview-2k-async', label: 'gemini-3-pro-image-preview-2k-async (2k 异步)', shortLabel: 'nbp2k-async', shortCode: 'nbp2ka', description: '异步 2K 图片生成（轮询获取结果）', type: 'image', vendor: 'google', recommendedScore: 97 },
        'gemini-3-pro-image-preview-4k-async': { id: 'gemini-3-pro-image-preview-4k-async', label: 'gemini-3-pro-image-preview-4k-async (4k 异步)', shortLabel: 'nbp4k-async', shortCode: 'nbp4ka', description: '异步 4K 图片生成（轮询获取结果）', type: 'image', vendor: 'google', recommendedScore: 45 },
        'doubao-seedream-4-0-250828': { id: 'doubao-seedream-4-0-250828', label: 'Seedream 4.0', shortLabel: 'Seedream 4.0', shortCode: 'sd4', description: '即梦 Seedream 4.0 图片生成，支持 2K/4K', type: 'image', vendor: 'bytedance', tags: ['seedream'], recommendedScore: 94 },
        'doubao-seedream-4-5-251128': { id: 'doubao-seedream-4-5-251128', label: 'Seedream 4.5', shortLabel: 'Seedream 4.5', shortCode: 'sd45', description: '即梦 Seedream 4.5 图片生成，支持 2K/4K', type: 'image', vendor: 'bytedance', tags: ['seedream'], recommendedScore: 44 },
        'doubao-seedream-5-0-260128': { id: 'doubao-seedream-5-0-260128', label: 'Seedream 5.0 lite', shortLabel: 'Seedream 5.0 lite', shortCode: 'sd5', description: '即梦 Seedream 5.0 lite 图片生成，支持 2K/3K', type: 'image', vendor: 'bytedance', tags: ['seedream'] },
        'doubao-seedream-5-0-pro-260628': { id: 'doubao-seedream-5-0-pro-260628', label: 'Seedream 5.0 Pro', shortLabel: 'Seedream 5.0 Pro', shortCode: 'sd5p', description: '即梦 Seedream 5.0 Pro 图片模型', type: 'image', vendor: 'bytedance', tags: ['seedream', 'pro'] },
        'doubao-seedream-5-0-flash-260915': { id: 'doubao-seedream-5-0-flash-260915', label: 'Seedream 5.0 Flash', shortLabel: 'Seedream Flash', shortCode: 'sd5f', description: 'Seedream 5.0 Flash，支持 1K/1.5K/2K 和透明 PNG 参考图生成', type: 'image', vendor: 'bytedance', tags: ['seedream', 'flash'] },
        'doubao-seedream-5-5-261028': { id: 'doubao-seedream-5-5-261028', label: 'Seedream 5.5', shortLabel: 'Seedream 5.5', shortCode: 'sd55', description: '即梦 Seedream 5.5 图片生成与编辑，支持多参考图、透明输出与 1K/1.5K/2K 档位', type: 'image', vendor: 'bytedance', tags: ['seedream'] },
        'seedream-v4': { id: 'seedream-v4', label: 'Seedream V4', shortLabel: 'Seedream V4', shortCode: 'sdv4', description: '即梦 Seedream V4 图片生成', type: 'image', vendor: 'bytedance', tags: ['seedream', 'new'], recommendedScore: 43 },
        'gpt-4o-image': { id: 'gpt-4o-image', label: 'GPT-4o Image', shortCode: 'g4oi', description: 'OpenAI 多模态图片模型', type: 'image', vendor: 'openai', recommendedScore: -999 },
        'qwen-image-2.0': { id: 'qwen-image-2.0', label: 'Qwen Image 2.0', shortCode: 'qwi2', description: '通义千问图片生成模型', type: 'image', vendor: 'qwen', tags: ['new'], recommendedScore: 86 },
        kling_image: { id: 'kling_image', label: 'Kling Image', shortCode: 'kimg', description: 'Kling 文生图模型', type: 'image', vendor: 'kling' },
        kling_video: { id: 'kling_video', label: 'Kling', shortCode: 'kling', description: 'Kling 标准视频能力，版本通过 model_name 选择', type: 'video', vendor: 'kling' },
        'doubao-seedance-2-0-260128': { id: 'doubao-seedance-2-0-260128', label: 'Seedance 2.0', shortCode: 'sc20', description: 'Seedance 2.0 多模态视频生成，支持 4-12 秒与 480p/720p/1080p 输出', type: 'video', vendor: 'bytedance', isVip: true, tags: ['new', 'seedance', 'seedance-2'], recommendedScore: 101 },
        'doubao-seedance-2-0-fast-260128': { id: 'doubao-seedance-2-0-fast-260128', label: 'Seedance 2.0 Fast', shortCode: 'sc20f', description: 'Seedance 2.0 高速视频生成，支持 4-12 秒与 480p/720p/1080p', type: 'video', vendor: 'bytedance', tags: ['new', 'seedance', 'seedance-2'], recommendedScore: 100 },
        'doubao-seedance-2-0-mini-260615': { id: 'doubao-seedance-2-0-mini-260615', label: 'Seedance 2.0 Mini', shortCode: 'sc20m', description: 'Seedance 2.0 轻量视频生成，支持 4-12 秒与 480p/720p/1080p', type: 'video', vendor: 'bytedance', tags: ['new', 'seedance', 'seedance-2'], recommendedScore: 99 },
        'seedance-1.5-pro': { id: 'seedance-1.5-pro', label: 'Seedance 1.5 Pro', shortCode: 'sc15p', description: '即梦 1.5 Pro 有声视频，支持首尾帧', type: 'video', vendor: 'bytedance', isVip: true, recommendedScore: 97 },
        'seedance-1.0-pro': { id: 'seedance-1.0-pro', label: 'Seedance 1.0 Pro', shortCode: 'sc10p', description: '即梦 1.0 Pro，支持首尾帧', type: 'video', vendor: 'bytedance', recommendedScore: 96 },
        'seedance-1.0-pro-fast': { id: 'seedance-1.0-pro-fast', label: 'Seedance 1.0 Fast', shortCode: 'sc10f', description: '即梦 1.0 快速模式，仅首帧', type: 'video', vendor: 'bytedance', recommendedScore: 95 },
        'seedance-1.0-lite': { id: 'seedance-1.0-lite', label: 'Seedance 1.0 Lite', shortCode: 'sc10l', description: '即梦 1.0 Lite，支持首尾帧和参考图', type: 'video', vendor: 'bytedance', recommendedScore: 94 },
        'happyhorse-1.0-i2v': { id: 'happyhorse-1.0-i2v', label: 'HappyHorse 1.0 I2V', shortCode: 'h10i', description: 'HappyHorse 首帧图生视频，输出比例跟随首帧', type: 'video', vendor: 'happyhorse', tags: ['happyhorse'], recommendedScore: 89 },
        'happyhorse-1.0-r2v': { id: 'happyhorse-1.0-r2v', label: 'HappyHorse 1.0 R2V', shortCode: 'h10r', description: 'HappyHorse 多参考图生视频，支持 1-9 张参考图和比例控制', type: 'video', vendor: 'happyhorse', tags: ['happyhorse'], recommendedScore: 88 },
        'happyhorse-1.0-t2v': { id: 'happyhorse-1.0-t2v', label: 'HappyHorse 1.0 T2V', shortCode: 'h10t', description: 'HappyHorse 文生视频，支持分辨率、比例和 3-15 秒时长控制', type: 'video', vendor: 'happyhorse', tags: ['happyhorse'], recommendedScore: 87 },
        'happyhorse-1.0-video-edit': { id: 'happyhorse-1.0-video-edit', label: 'HappyHorse 1.0 Video Edit', shortCode: 'h10v', description: 'HappyHorse 视频参考生成视频，时长跟随输入视频，支持保留原音频', type: 'video', vendor: 'happyhorse', tags: ['happyhorse'], recommendedScore: 86 },
        'veo3.1': { id: 'veo3.1', label: 'Veo 3.1', shortCode: 'v31', description: '8秒快速模式，支持首尾帧', type: 'video', vendor: 'veo', isVip: true, recommendedScore: 93 },
        veo3: { id: 'veo3', label: 'Veo 3', shortCode: 'v3', description: '8秒视频', type: 'video', vendor: 'veo' },
        'veo3-pro': { id: 'veo3-pro', label: 'Veo 3 Pro', shortCode: 'v3p', description: '8秒高质量视频', type: 'video', vendor: 'veo', recommendedScore: 91 },
        'veo3.1-pro': { id: 'veo3.1-pro', label: 'Veo 3.1 Pro', shortCode: 'v31p', description: '8秒高质量模式，支持首尾帧', type: 'video', vendor: 'veo', recommendedScore: 50 },
        'veo3.1-components': { id: 'veo3.1-components', label: 'Veo 3.1 Components', shortCode: 'v31c', description: '8秒模式，支持3张参考图', type: 'video', vendor: 'veo', recommendedScore: 48 },
        'omni-flash': { id: 'omni-flash', label: 'Gemini Omni Flash', shortCode: 'omf', description: '8秒快速模式，支持首尾帧', type: 'video', vendor: 'google', isVip: true, recommendedScore: 93 },
        'omni-flash-components': { id: 'omni-flash-components', label: 'Gemini Omni Flash Components', shortCode: 'omfc', description: '8秒模式，支持3张参考图', type: 'video', vendor: 'google', recommendedScore: 48 },
        'veo3.1-4k': { id: 'veo3.1-4k', label: 'Veo 3.1 4K', shortCode: 'v314k', description: '8秒4K模式，支持首尾帧', type: 'video', vendor: 'veo', recommendedScore: 82 },
        'veo3.1-components-4k': { id: 'veo3.1-components-4k', label: 'Veo 3.1 Components 4K', shortCode: 'v31c4k', description: '8秒4K模式，支持3张参考图', type: 'video', vendor: 'veo', recommendedScore: 47 },
        'veo3.1-pro-4k': { id: 'veo3.1-pro-4k', label: 'Veo 3.1 Pro 4K', shortCode: 'v31p4k', description: '8秒高质量4K模式，支持首尾帧', type: 'video', vendor: 'veo', recommendedScore: 49 },
        'veo3-fast': { id: 'veo3-fast', label: 'Veo 3 Fast', shortCode: 'v3f', description: '8秒快速视频生成', type: 'video', vendor: 'veo', recommendedScore: 83 },
        'veo3-frames': { id: 'veo3-frames', label: 'Veo 3 Frames', shortCode: 'v3fr', description: '8秒视频，支持帧控制', type: 'video', vendor: 'veo', tags: ['new'], recommendedScore: 51 },
        'veo3-fast-frames': { id: 'veo3-fast-frames', label: 'Veo 3 Fast Frames', shortCode: 'v3ff', description: '8秒快速视频，支持帧控制', type: 'video', vendor: 'veo', tags: ['new'], recommendedScore: 92 },
        'veo3-pro-frames': { id: 'veo3-pro-frames', label: 'Veo 3 Pro Frames', shortCode: 'v3pf', description: '8秒高质量视频，支持帧控制', type: 'video', vendor: 'veo', recommendedScore: 52 },
        'kling-video-o1': { id: 'kling-video-o1', label: 'Kling Video O1', shortCode: 'kvo1', description: 'Kling Video O1 智能视频生成', type: 'video', vendor: 'kling', recommendedScore: 54 },
        'kling-video-o1-edit': { id: 'kling-video-o1-edit', label: 'Kling Video O1 Edit', shortCode: 'kvo1e', description: 'Kling Video O1 视频编辑', type: 'video', vendor: 'kling', recommendedScore: 53 },
        'gpt-6-sol': { id: 'gpt-6-sol', label: 'GPT-6 Sol', shortCode: 'g6s', description: 'GPT-6 通用推理、代码与智能体路由', type: 'text', vendor: 'openai', isVip: true, tags: ['new'] },
        'gpt-6-luna': { id: 'gpt-6-luna', label: 'GPT-6 Luna', shortCode: 'g6l', description: 'GPT-6 高响应文本与代码路由', type: 'text', vendor: 'openai', tags: ['new'] },
        'gpt-5.6-sol': { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', shortCode: 'g56s', description: 'GPT-5.6 通用推理、代码与智能体路由', type: 'text', vendor: 'openai', isVip: true, tags: ['new'], recommendedScore: 109 },
        'gpt-5.6-terra': { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', shortCode: 'g56t', description: 'GPT-5.6 通用推理、代码与复杂任务路由', type: 'text', vendor: 'openai', isVip: true, tags: ['new'], recommendedScore: 108 },
        'gpt-5.6-luna': { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', shortCode: 'g56l', description: 'GPT-5.6 高响应文本与代码路由', type: 'text', vendor: 'openai', tags: ['new'], recommendedScore: 107 },
        'deepseek-v4-pro': { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', shortCode: 'dsv4p', description: 'DeepSeek V4 通用对话、代码与工具调用路由', type: 'text', vendor: 'deepseek', tags: ['new'], recommendedScore: 106 },
        'deepseek-v4-flash': { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', shortCode: 'dsv4f', description: 'DeepSeek V4 低延迟文本与代码路由', type: 'text', vendor: 'deepseek', tags: ['new'], recommendedScore: 105 },
        'deepseek-v4-flash-0731': { id: 'deepseek-v4-flash-0731', label: 'DeepSeek V4 Flash 0731', shortCode: 'dsv4f7', description: 'DeepSeek V4 Flash 0731 高速路由', type: 'text', vendor: 'deepseek', tags: ['new'], recommendedScore: 104 },
        'deepseek-v4.1-flash-1017': { id: 'deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash 1017', shortCode: 'dsv41f', description: 'DeepSeek V4.1 Flash 1017 —— 对话助手的默认文本模型', type: 'text', vendor: 'deepseek', tags: ['new'], recommendedScore: 103 },
        'deepseek-v4.1-flash': { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', shortCode: 'dsv41', description: 'DeepSeek V4.1 Flash 低延迟文本与代码路由', type: 'text', vendor: 'deepseek', tags: ['new'], recommendedScore: 102 },
        'deepseek-v3.2': { id: 'deepseek-v3.2', label: 'DeepSeek V3.2', shortCode: 'ds32', description: 'DeepSeek 最新大语言模型，性价比高', type: 'text', vendor: 'deepseek', recommendedScore: 94 },
        'deepseek-v3.2-thinking': { id: 'deepseek-v3.2-thinking', label: 'DeepSeek V3.2 Thinking', shortCode: 'ds32t', description: 'DeepSeek V3.2 推理增强版', type: 'text', vendor: 'deepseek', tags: ['new'], recommendedScore: 80 },
        'deepseek-v3': { id: 'deepseek-v3', label: 'DeepSeek V3', shortCode: 'ds3', description: 'DeepSeek 通用模型', type: 'text', vendor: 'deepseek', recommendedScore: 93 },
        'deepseek-r1': { id: 'deepseek-r1', label: 'DeepSeek R1', shortCode: 'dsr1', description: 'DeepSeek 推理模型', type: 'text', vendor: 'deepseek', recommendedScore: 77 },
        'claude-opus-4-5-20251101': { id: 'claude-opus-4-5-20251101', label: 'Claude Opus 4.5', shortCode: 'op45', description: 'Anthropic 旗舰模型，推理能力最强', type: 'text', vendor: 'anthropic', isVip: true, recommendedScore: 84 },
        'claude-opus-4-6': { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', shortCode: 'op46', description: 'Anthropic 最新旗舰模型', type: 'text', vendor: 'anthropic', isVip: true, tags: ['new'], recommendedScore: 98 },
        'claude-opus-5-5': { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', shortCode: 'op55', description: 'Anthropic 新一代旗舰模型，适合复杂推理与代码任务', type: 'text', vendor: 'anthropic', isVip: true, tags: ['new'] },
        'claude-sonnet-4-5-20250929': { id: 'claude-sonnet-4-5-20250929', label: 'Claude Sonnet 4.5', shortCode: 'sn45', description: 'Anthropic 均衡模型，性能与速度兼顾', type: 'text', vendor: 'anthropic', isVip: true, recommendedScore: 78 },
        'claude-sonnet-4-5-20250929-thinking': { id: 'claude-sonnet-4-5-20250929-thinking', label: 'Claude Sonnet 4.5 Thinking', shortCode: 'sn45t', description: 'Anthropic 推理增强版', type: 'text', vendor: 'anthropic', isVip: true, recommendedScore: 86 },
        'claude-sonnet-4-6': { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', shortCode: 'sn46', description: 'Anthropic 最新均衡模型', type: 'text', vendor: 'anthropic', isVip: true, tags: ['new'], recommendedScore: 76 },
        'gemini-2.5-pro-all': { id: 'gemini-2.5-pro-all', label: 'Gemini 2.5 Pro All', shortCode: 'g25pa', description: 'Google 全功能专业版模型', type: 'text', vendor: 'google-generic', recommendedScore: 87 },
        'gemini-3-pro-preview': { id: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview', shortCode: 'g3pp', description: 'Google 最新预览模型，能力强大', type: 'text', vendor: 'google-generic', isVip: true, recommendedScore: 79 },
        'gemini-3-pro-preview-thinking': { id: 'gemini-3-pro-preview-thinking', label: 'Gemini 3 Pro Preview Thinking', shortCode: 'g3ppt', description: 'Google 预览推理增强版', type: 'text', vendor: 'google-generic', isVip: true, tags: ['new'], recommendedScore: 81 },
        'gpt-5.5': { id: 'gpt-5.5', label: 'GPT-5.5', shortCode: 'g55', description: 'OpenAI 最新旗舰文本模型', type: 'text', vendor: 'openai', isVip: true, tags: ['new'], recommendedScore: 99 },
        'gpt-5.4': { id: 'gpt-5.4', label: 'GPT-5.4', shortCode: 'g54', description: 'OpenAI 最新旗舰模型', type: 'text', vendor: 'openai', isVip: true, recommendedScore: 97 },
        'gpt-5.1': { id: 'gpt-5.1', label: 'GPT-5.1', shortCode: 'g51', description: 'OpenAI 旗舰模型', type: 'text', vendor: 'openai', isVip: true, tags: ['new'], recommendedScore: 89 },
        'gpt-5.4-mini': { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', shortCode: 'g54m', description: 'OpenAI 轻量高性价比模型', type: 'text', vendor: 'openai', tags: ['new'], recommendedScore: 83 },
        'gpt-5-pro': { id: 'gpt-5-pro', label: 'GPT-5 Pro', shortCode: 'g5p', description: 'OpenAI 高能力 Pro 模型', type: 'text', vendor: 'openai', isVip: true, tags: ['new'], recommendedScore: 96 },
        'gpt-5-chat-latest': { id: 'gpt-5-chat-latest', label: 'GPT-5 Chat Latest', shortCode: 'g5cl', description: 'OpenAI GPT-5 最新聊天别名', type: 'text', vendor: 'openai', tags: ['new'], recommendedScore: 88 },
        'gpt-5.2': { id: 'gpt-5.2', label: 'GPT-5.2', shortCode: 'g52', description: 'OpenAI 新一代旗舰模型', type: 'text', vendor: 'openai', isVip: true, tags: ['new'], recommendedScore: 90 },
        'grok-4': { id: 'grok-4', label: 'Grok 4', shortCode: 'gk4', description: 'xAI 最新旗舰模型', type: 'text', vendor: 'xai', isVip: true, recommendedScore: 95 },
        'grok-4.2': { id: 'grok-4.2', label: 'Grok 4.2', shortCode: 'gk42', description: 'xAI 最新 Grok 模型', type: 'text', vendor: 'xai', isVip: true, tags: ['new'], recommendedScore: 92 },
        'grok-4.7': { id: 'grok-4.7', label: 'Grok 4.7', shortCode: 'gk47', description: 'xAI 新一代 Grok 模型，适合代码与复杂分析', type: 'text', vendor: 'xai', isVip: true, tags: ['new'] },
        'gemini-3.1-pro-preview': { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview', shortCode: 'g31pp', description: 'Google Gemini 3.1 Pro 最新预览版', type: 'text', vendor: 'google-generic', isVip: true, recommendedScore: 82 },
        'gemini-3.1-pro-preview-thinking': { id: 'gemini-3.1-pro-preview-thinking', label: 'Gemini 3.1 Pro Preview Thinking', shortCode: 'g31pt', description: 'Google Gemini 3.1 Pro 推理增强版', type: 'text', vendor: 'google-generic', isVip: true, tags: ['new'], recommendedScore: 85 },
        'doubao-seed-1-6-thinking-250715': { id: 'doubao-seed-1-6-thinking-250715', label: '豆包 Seed 1.6 Thinking', shortCode: 'dbt', description: '豆包最新思考模型', type: 'text', vendor: 'bytedance', recommendedScore: 91 },
        suno_music: { id: 'suno_music', label: 'Suno Music', shortLabel: 'Suno 音乐', shortCode: 'suno', description: 'Suno 音乐生成入口（通过 mv 决定实际版本）', type: 'audio', vendor: 'suno', tags: ['audio', 'music', 'suno'] },
        'MiniMax-H3': { id: 'MiniMax-H3', label: 'MiniMax-H3', shortCode: 'mh3', description: 'MiniMax-H3 视频生成模型', type: 'video', vendor: 'minimax', tags: ['new'] },
        'sora-2': { id: 'sora-2', label: 'Sora 2', shortCode: 's2', description: '10s/15s 默认标清，支持故事场景模式', type: 'video', vendor: 'sora', isVip: true, recommendedScore: 60 },
        'sora-2-4s': { id: 'sora-2-4s', label: 'Sora 2 · 4s', shortCode: 's24', description: '4秒固定时长，模型名已包含时长', type: 'video', vendor: 'sora', isVip: true, recommendedScore: 58 },
        'sora-2-8s': { id: 'sora-2-8s', label: 'Sora 2 · 8s', shortCode: 's28', description: '8秒固定时长，模型名已包含时长', type: 'video', vendor: 'sora', isVip: true, recommendedScore: 57 },
        'sora-2-12s': { id: 'sora-2-12s', label: 'Sora 2 · 12s', shortCode: 's212', description: '12秒固定时长，模型名已包含时长', type: 'video', vendor: 'sora', isVip: true, recommendedScore: 56 },
        'sora-2-pro': { id: 'sora-2-pro', label: 'Sora 2 Pro', shortCode: 's2p', description: '10s/15s/25s 高清，支持故事场景模式', type: 'video', vendor: 'sora', recommendedScore: 59 },
        'sora-2-15s': { id: 'sora-2-15s', label: 'Sora 2 · 15s', shortCode: 's215', description: '15秒固定时长，模型名已包含时长', type: 'video', vendor: 'sora', recommendedScore: 55 },
    };

    // ── Image parameter aliases (constants/model-config.ts:1686) ───────
    //
    // OpenTu ``IMAGE_PARAMETER_MODEL_ALIASES`` — providers expose some
    // built-in image models under a different id (``nano-banana``,
    // ``seedream-5.0``, …). The alias maps an arbitrary id onto the
    // canonical model so its parameter metadata still resolves.
    const IMAGE_PARAMETER_MODEL_ALIASES = {
        'nano-banana': 'gemini-2.5-flash-image',
        'nano-banana-2': 'gemini-3.1-flash-image-preview',
        'nano-banana-3': 'gemini-nano-banana-3',
        'gemini-3.1-flash-image': 'gemini-3.1-flash-image-preview',
        'gemini-3-pro-image': 'gemini-3-pro-image-preview',
        'doubao-seedream-5-0-lite-260128': 'doubao-seedream-5-0-260128',
        'seedream-5.0': 'doubao-seedream-5-0-260128',
    };

    // ── Seedream 家族标签 → 规范型号 ID ───────────────────────────────
    //
    // 供应商对同一代 Seedream 的 ID 命名不一致（OpenTu
    // ``constants/model-config.ts:2381-2388``）：

    // - ``doubao-seedream-5-5-261028``（火山官方）
    // - ``seedream-v5.5``（版本号前缀写法）
    // - ``seedream-v5.5/layer-decomposition``（带子路径的渠道模型）
    //
    // 别名表会随渠道不断增加而膨胀，所以这里从 ID **推导**家族标签
    // （``seedream-model-family.js``），再由家族标签接回规范型号。
    // 这样参数元数据可以用「精确 ID + 家族标签」双通道匹配。
    const SEEDREAM_FAMILY_MODEL_IDS = {
        'seedream-4': ['doubao-seedream-4-0-250828', 'doubao-seedream-4-5-251128'],
        'seedream-5-lite': ['doubao-seedream-5-0-260128'],
        'seedream-5-pro': ['doubao-seedream-5-0-pro-260628'],
        'seedream-5-flash': ['doubao-seedream-5-0-flash-260915'],
        'seedream-5-5': ['doubao-seedream-5-5-261028'],
    };

    /**
     * The Seedream family tags of a model id.
     *
     * The family module is a separate file, so it may not be loaded yet
     * (the catalogue is used by the discovery dialog on its own). The
     * fallback keeps the catalogue working without it.
     */
    function seedreamFamilyTags(modelId) {
        const family = window.MagpieSeedreamFamily;
        if (family && typeof family.deriveSeedreamFamilyTags === 'function') {
            return family.deriveSeedreamFamilyTags(modelId);
        }
        // Without the family module the exact-id path still works — only
        // the channel-style spellings stay unresolved.
        return [];
    }

    /**
     * The canonical model id a channel-style Seedream spelling belongs to.
     *
     * ``seedream-v5.5`` → ``doubao-seedream-5-5-261028``.
     */
    function seedreamCanonicalModelId(modelId) {
        const tags = seedreamFamilyTags(modelId);
        for (let i = 0; i < tags.length; i += 1) {
            const ids = SEEDREAM_FAMILY_MODEL_IDS[tags[i]];
            if (ids && ids.length) return ids[0];
        }
        return null;
    }

    // ── Recommendation ─────────────────────────────────────────────────

    // OpenTu ``getStaticModelConfig`` (constants/model-config.ts:1729-1757).
    //
    // An exact catalogue hit wins. Otherwise the id is looked up in the
    // alias table and the canonical model's parameter metadata is reused —
    // but the id / label / shortLabel are rewritten to the discovered id,
    // because that is what the provider actually accepts.
    function getStaticModelConfig(modelId) {
        const key = String(modelId || '');
        const exactMatch = MODEL_CATALOG[key];
        if (exactMatch) return exactMatch;

        const sourceId = IMAGE_PARAMETER_MODEL_ALIASES[key.toLowerCase()];
        const sourceModel = sourceId ? MODEL_CATALOG[sourceId] : undefined;
        if (!sourceModel) return undefined;

        return Object.assign({}, sourceModel, {
            id: key,
            label: key,
            shortLabel: key,
            description: key === 'seedream-5.0'
                ? '即梦 Seedream 5.0 图片生成'
                : sourceModel.description,
            // Only Doubao keeps a short code across an alias.
            shortCode: sourceModel.vendor === 'bytedance'
                ? sourceModel.shortCode
                : undefined,
        });
    }

    /**
     * The model config of a channel-style Seedream spelling.
     *
     * The catalogue only lists the official ids (``doubao-seedream-5-5-261028``),
     * but the providers use their own spellings (``seedream-v5.5``,
     * ``seedream-v5.5/layer-decomposition``). Without this the catalogue
     * lookup misses → the parameter list comes back empty → the 参数 button
     * disappears.
     *
     * The canonical model's metadata is reused, but the id / label stay the
     * discovered ones — the provider only accepts its own spelling.
     */
    function getSeedreamFamilyModelConfig(modelId) {
        const canonicalId = seedreamCanonicalModelId(modelId);
        if (!canonicalId) return undefined;
        const sourceModel = MODEL_CATALOG[canonicalId];
        if (!sourceModel) return undefined;

        const key = String(modelId || '');
        return Object.assign({}, sourceModel, {
            id: key,
            label: key,
            shortLabel: key,
            // The short code belongs to the family, not to one spelling.
            shortCode: sourceModel.shortCode,
            tags: (sourceModel.tags || []).slice(),
        });
    }

    /**
     * The catalogue entry of a model id — exact hit, alias, or Seedream
     * family.
     */
    function resolveModelConfig(modelId) {
        return getStaticModelConfig(modelId)
            || getSeedreamFamilyModelConfig(modelId)
            || undefined;
    }

    // The recommendation gate the discovery dialog uses (tsx:128-131):
    // a discovered model counts as 推荐 when ``getStaticModelConfig``
    // resolves it. Alias ids resolve too, so ``nano-banana`` is recommended.
    function isRecommendedModel(modelId) {
        return Boolean(getStaticModelConfig(modelId));
    }

    // ── Display order (utils/model-sort.ts) ─────────────────────────────
    //
    // OpenTu sorts a group's models with ``sortModelsByDisplayPriority`` so
    // the recommended / newest models float to the top. Magpie used to sort
    // by raw id, which buried the good models among the rest.
    const MODEL_NAME_IGNORED_TOKENS = new Set([
        'vip', 'async', 'hd', 'uhd', 'flash', 'preview', 'pro',
    ]);

    function getModelSortKey(model) {
        return model.selectionKey || model.id;
    }

    function getExplicitSortOrder(model) {
        return Number.isFinite(model.sortOrder) ? Number(model.sortOrder) : null;
    }

    function getModelNameOrderKey(model) {
        const source = [model.shortLabel, model.label, model.id]
            .filter(Boolean).join(' ').toLowerCase();
        const tokens = source.match(/[a-z0-9]+(?:\.[a-z0-9]+)?/g) || [];
        const filtered = tokens.filter((token) => {
            if (MODEL_NAME_IGNORED_TOKENS.has(token)) return false;
            if (/^\d+s$/.test(token)) return false;
            if (/^\d+k$/.test(token)) return false;
            if (/^\d{6,}$/.test(token)) return false;
            if (/^v?\d+(?:\.\d+)+$/.test(token)) return false;
            if (/^\d+$/.test(token)) return false;
            return true;
        });
        return filtered.join(' ').trim() || source.trim();
    }

    function getVersionCandidates(text) {
        const tokens = String(text || '').toLowerCase().match(/[a-z0-9.]+/g) || [];
        const candidates = [];
        let run = [];
        const pushRun = () => {
            if (run.length > 0) { candidates.push(run); run = []; }
        };
        tokens.forEach((token) => {
            if (/^v?\d+(?:\.\d+)+$/.test(token)) {
                pushRun();
                candidates.push(token.replace(/^v/, '').split('.').map(Number));
                return;
            }
            if (/^\d+$/.test(token)) { run.push(Number(token)); return; }
            // ``v2`` counts as the version [2] (model-sort.ts:71-77).
            const prefixed = token.match(/^v(\d+)$/);
            if (prefixed) {
                pushRun();
                candidates.push([Number(prefixed[1])]);
                return;
            }
            pushRun();
        });
        pushRun();
        return candidates;
    }

    function compareVersionVectorsDesc(left, right) {
        const max = Math.max(left.length, right.length);
        for (let i = 0; i < max; i += 1) {
            const diff = (right[i] || 0) - (left[i] || 0);
            if (diff !== 0) return diff;
        }
        return 0;
    }

    function getBestVersionVector(model) {
        const source = [model.id, model.label, model.shortLabel, model.shortCode]
            .filter(Boolean).join(' ');
        const candidates = getVersionCandidates(source);
        if (candidates.length === 0) return [];
        return candidates.reduce((best, candidate) =>
            compareVersionVectorsDesc(candidate, best) < 0 ? candidate : best);
    }

    function getQualityWeight(model) {
        const source = [model.id, model.label, model.shortLabel, model.shortCode, model.description]
            .filter(Boolean).join(' ').toLowerCase();
        if (/\b(?:8k|uhd)\b/.test(source)) return 4;
        if (/\b4k\b/.test(source)) return 3;
        if (/\b2k\b/.test(source)) return 2;
        if (/\bhd\b/.test(source)) return 1;
        return 0;
    }

    function getTierWeight(model) {
        const source = [model.id, model.label, model.shortLabel, model.shortCode, model.description]
            .filter(Boolean).join(' ').toLowerCase();
        if (/\bpro\b/.test(source)) return 3;
        if (/\bultra\b/.test(source)) return 2;
        if (/\bmax\b/.test(source)) return 1;
        return 0;
    }

    // OpenTu ``compareModelsByDisplayPriority``.
    function compareModelsByDisplayPriority(left, right, options) {
        const opts = options || {};

        // An explicit ``sortOrder`` outranks everything else.
        const leftSortOrder = getExplicitSortOrder(left);
        const rightSortOrder = getExplicitSortOrder(right);
        if (leftSortOrder !== null || rightSortOrder !== null) {
            if (leftSortOrder === null) return 1;
            if (rightSortOrder === null) return -1;
            if (leftSortOrder !== rightSortOrder) return leftSortOrder - rightSortOrder;
        }

        const leftScore = Number.isFinite(left.recommendedScore) ? left.recommendedScore : null;
        const rightScore = Number.isFinite(right.recommendedScore) ? right.recommendedScore : null;
        if (leftScore !== null || rightScore !== null) {
            if (leftScore === null) return 1;
            if (rightScore === null) return -1;
            if (leftScore !== rightScore) return rightScore - leftScore;
        }
        const leftIsNew = Array.isArray(left.tags) && left.tags.includes('new');
        const rightIsNew = Array.isArray(right.tags) && right.tags.includes('new');
        if (leftIsNew !== rightIsNew) return leftIsNew ? -1 : 1;

        const nameDiff = getModelNameOrderKey(left).localeCompare(getModelNameOrderKey(right), 'zh-Hans-CN');
        if (nameDiff !== 0) return nameDiff;

        const versionDiff = compareVersionVectorsDesc(
            getBestVersionVector(left), getBestVersionVector(right));
        if (versionDiff !== 0) return versionDiff;

        const tierDiff = getTierWeight(right) - getTierWeight(left);
        if (tierDiff !== 0) return tierDiff;

        const qualityDiff = getQualityWeight(right) - getQualityWeight(left);
        if (qualityDiff !== 0) return qualityDiff;

        if (Boolean(left.isVip) !== Boolean(right.isVip)) return left.isVip ? -1 : 1;

        // ``fallbackOrderMap`` lets a caller pin the picker's own order.
        const fallbackOrderMap = opts.fallbackOrderMap;
        if (fallbackOrderMap) {
            const leftIndex = fallbackOrderMap.get(getModelSortKey(left));
            const rightIndex = fallbackOrderMap.get(getModelSortKey(right));
            if (leftIndex !== undefined || rightIndex !== undefined) {
                if (leftIndex === undefined) return 1;
                if (rightIndex === undefined) return -1;
                if (leftIndex !== rightIndex) return leftIndex - rightIndex;
            }
        }

        const leftName = String(left.shortLabel || left.label || left.id || '').toLowerCase();
        const rightName = String(right.shortLabel || right.label || right.id || '').toLowerCase();
        return leftName.localeCompare(rightName, 'zh-Hans-CN');
    }

    // OpenTu ``sortModelsByDisplayPriority``.
    function sortModelsByDisplayPriority(models, options) {
        return (models || []).slice()
            .sort((left, right) => compareModelsByDisplayPriority(left, right, options));
    }

    window.MagpieModelCatalog = {
        MODEL_CATALOG: MODEL_CATALOG,
        BUILT_IN_MODEL_RECOMMENDATION_SCORES: BUILT_IN_MODEL_RECOMMENDATION_SCORES,
        IMAGE_PARAMETER_MODEL_ALIASES: IMAGE_PARAMETER_MODEL_ALIASES,
        SEEDREAM_FAMILY_MODEL_IDS: SEEDREAM_FAMILY_MODEL_IDS,
        getStaticModelConfig: getStaticModelConfig,
        getSeedreamFamilyModelConfig: getSeedreamFamilyModelConfig,
        resolveModelConfig: resolveModelConfig,
        seedreamFamilyTags: seedreamFamilyTags,
        seedreamCanonicalModelId: seedreamCanonicalModelId,
        isRecommendedModel: isRecommendedModel,
        compareModelsByDisplayPriority: compareModelsByDisplayPriority,
        sortModelsByDisplayPriority: sortModelsByDisplayPriority,
    };
})();
