/**
 * MagpieModelConfig — generation parameters per model.
 *
 * Ported verbatim from OpenTu's packages/drawnix/src/constants/model-config.ts
 * so the composer's 参数 menu offers exactly the same options, the same
 * ordering and the same compatibility rules. Kept as data + pure helpers; all
 * rendering lives in ai-input-bar.js.
 *
 * Original file: model-config.ts (ParamConfig, ALL_PARAMS, getCompatibleParams)
 */

(function (window) {
    'use strict';

    // ── Model-id groups (model-config.ts:2006-2148) ────────────────────────

const SEEDANCE_25_MODEL_ID = 'doubao-seedance-2-5-260628';

const SORA_MODE_PARAM_ID = 'sora_mode';

const FLUX_3_IMAGE_MODEL_ID = 'flux-3-image';
const FLUX_3_IMAGE_ASPECT_RATIOS = ['auto', '21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4', '1:1', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2', '9:21'];
const FLUX_3_IMAGE_RESOLUTIONS = ['768sq', '1k', '1.5k', '2k', '4k'];
const TUZI_FLUX_3_IMAGE_RESOLUTIONS = ['1k', '2k', '4k'];

const VEO_MODEL_IDS = [
  'veo3',
  'veo3-pro',
  'veo3-fast',
  'veo3-pro-frames',
  'veo3.1',
  'veo3.1-pro',
  'veo3.1-components',
  'omni-flash',
  'omni-flash-components',
];

/** Veo 4K 系列模型 ID（4K分辨率，只支持 8 秒） */
const VEO_4K_MODEL_IDS = ['veo3.1-4k', 'veo3.1-components-4k', 'veo3.1-pro-4k'];

/** All Veo模型 ID（用于时长参数） */
const ALL_VEO_MODEL_IDS = [...VEO_MODEL_IDS, ...VEO_4K_MODEL_IDS];

const SORA_2_MODEL_IDS = ['sora-2'];

/** Sora 2 Pro 模型（支持 10/15/25 秒和高清尺寸） */
const SORA_2_PRO_MODEL_IDS = ['sora-2-pro'];

/** Sora 2 固定时长模型（模型名已包含时长，不传 seconds） */
const SORA_2_FIXED_MODEL_IDS = [
  'sora-2-4s',
  'sora-2-8s',
  'sora-2-12s',
  'sora-2-15s',
];

/** Seedance 视频模型 ID */
const SEEDANCE_MODEL_IDS = [
  'seedance-1.5-pro',
  'seedance-1.0-pro',
  'seedance-1.0-pro-fast',
  'seedance-1.0-lite',
];

const SEEDANCE_20_MODEL_IDS = [
  'doubao-seedance-2-0-260128',
  'doubao-seedance-2-0-fast-260128',
  'doubao-seedance-2-0-mini-260615',
];

const SEEDANCE_2_MODEL_IDS = [...SEEDANCE_20_MODEL_IDS, SEEDANCE_25_MODEL_ID];

const SEEDANCE_25_DURATION_OPTIONS = Array.from({ length: 27 }, (_, index) => {
  const value = String(index + 4);
  return { value, label: `${value}秒` };
});

const SEEDANCE_25_RATIO_OPTIONS = [
  { value: '16:9', label: '16:9 横屏' },
  { value: '4:3', label: '4:3 横屏' },
  { value: '1:1', label: '1:1 方形' },
  { value: '3:4', label: '3:4 竖屏' },
  { value: '9:16', label: '9:16 竖屏' },
  { value: '21:9', label: '21:9 超宽屏' },
  { value: 'adaptive', label: 'Auto' },
];

const MINIMAX_H3_MODEL_IDS = ['MiniMax-H3'];

/** HappyHorse 视频模型 ID */
const HAPPYHORSE_MODEL_IDS = [
  'happyhorse-1.0-i2v',
  'happyhorse-1.0-r2v',
  'happyhorse-1.0-t2v',
  'happyhorse-1.0-video-edit',
];

const HAPPYHORSE_RATIO_MODEL_IDS = ['happyhorse-1.0-r2v', 'happyhorse-1.0-t2v'];

/** Seedream 图片模型 ID */
const SEEDREAM_IMAGE_MODEL_IDS = [
  'doubao-seedream-4-0-250828',
  'doubao-seedream-4-5-251128',
  'doubao-seedream-5-0-260128',
  'doubao-seedream-5-0-pro-260628',
];

/**
 * Seedream 5.5（OpenTu ``SEEDREAM_55_MODEL_ID``）。
 *
 * 5.5 不在 ``SEEDREAM_IMAGE_MODEL_IDS`` 里：它不用旧的「比例 + 2K/3K/4K
 * 质量」那套参数，而是有原生的分辨率档位（1K / 1.5K / 2K）和一份独立的
 * 比例表（OpenTu ``constants/model-config.ts:78`` 与 ``:3281-3347``）。
 */
const SEEDREAM_55_MODEL_ID = 'doubao-seedream-5-5-261028';

/**
 * Seedream 5.5 的家族标签（OpenTu ``constants/seedream-model-family.ts``）。
 *
 * 渠道会用版本号前缀写法暴露同一个模型（``seedream-v5.5``、
 * ``seedream-v5.5/layer-decomposition``）。这些写法不在内置型号目录里，
 * 只能靠家族标签接回同一套参数契约 —— 否则参数列表为空，参数按钮消失。
 */
const SEEDREAM_55_FAMILY_TAG = 'seedream-5-5';

/**
 * The remaining Seedream family tags.
 *
 * The channel spellings (``seedream-4.5``, ``seedream-v5.0``) are the same
 * models as the official ids — the family tags let them inherit the right
 * parameter set.
 */
const SEEDREAM_4_FAMILY_TAG = 'seedream-4';
const SEEDREAM_5_LITE_FAMILY_TAG = 'seedream-5-lite';
const SEEDREAM_5_PRO_FAMILY_TAG = 'seedream-5-pro';

/**
 * Seedream 5.0 Flash（OpenTu ``constants/seedream-flash.ts``）。
 *
 * Flash 有自己的一套参数：原生档位（1K / 1.5K / 2K），没有独立比例表，
 * 并且透明背景必须配一张带透明通道的 PNG 参考图（OpenTu
 * ``constants/model-config.ts:3671-3721``）。
 */
const SEEDREAM_FLASH_MODEL_ID = 'doubao-seedream-5-0-flash-260915';

/**
 * Seedream 5.0 Flash 的家族标签。
 *
 * 渠道也会用 ``seedream-v5-flash`` 这种写法暴露 Flash —— 它有自己的一套
 * 参数（原生档位、提示词优化），不能落到旧版比例表上。
 */
const SEEDREAM_FLASH_FAMILY_TAG = 'seedream-5-flash';

/** 支持独立分辨率档位的 GPT Image 2.5 模型。 */
const GPT_IMAGE_25_EXTENDED_MODEL_IDS = [
  'gpt-image-2.5',
  'gpt-image-2.5-vip',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5-flare',
];

/** 支持扩展比例和 1K / 2K / 4K 分辨率的 GPT Image 模型 ID */
const GPT_IMAGE_2_MODEL_IDS = [
  'gpt-image-2-vip',
  'gpt-image-2',
  'gpt-image2-vip',
  'gpt-image2',
  ...GPT_IMAGE_25_EXTENDED_MODEL_IDS,
];

/**
 * The ratios the GPT Image family knows
 * (OpenTu image-size-quality-resolver.ts KNOWN_GPT_IMAGE_RATIOS:134-145).
 */
const KNOWN_GPT_IMAGE_RATIOS = [
  '1x1', '2x3', '3x2', '3x4', '4x3', '4x5', '5x4', '9x16', '16x9', '21x9',
];

/** GPT Image 2.5 模型 ID（仅支持官方三种像素尺寸） */
const GPT_IMAGE_25_MODEL_IDS = ['gpt-image-2.5-1k'];

/**
 * The GPT Image 2.6 family (OpenTu model-config.ts:78-120).
 *
 * ``gpt-image-2.6-1k`` is the verified channel: it only knows six
 * verified sizes, it accepts the legacy ``response_format`` field and it
 * requests a GIF through the *prompt*. The other three models know the
 * eleven ratios, they combine a ratio with a resolution tier, and they
 * reject the legacy ``response_format`` field.
 */
const GPT_IMAGE_26_1K_MODEL_ID = 'gpt-image-2.6-1k';

const GPT_IMAGE_26_MODEL_IDS = [
    'gpt-image-2.6',
    GPT_IMAGE_26_1K_MODEL_ID,
    'gpt-image-2.6-flare',
    'gpt-image-2.6-sunburst',
];

/** GPT Image 2.6 已验证的尺寸档（比例标记与像素尺寸）。 */
const GPT_IMAGE_26_SIZE_OPTIONS = [
    { value: 'auto', label: '自动（原始尺寸）' },
    { value: '1024x1024', label: '1:1 方形' },
    { value: '1024x1536', label: '2:3 竖版' },
    { value: '1536x1024', label: '3:2 横版' },
    { value: '16x9', label: '16:9 横屏' },
    { value: '9x16', label: '9:16 竖屏' },
];

/**
 * GPT Image 2.6 静态输出的比例（OpenTu model-config.ts:93-105
 * ``GPT_IMAGE_26_RASTER_SIZE_OPTIONS``）——支持分辨率档位的三个型号用。
 */
const GPT_IMAGE_26_RASTER_SIZE_OPTIONS = [
    { value: 'auto', label: '自动' },
    { value: '1x1', label: '1:1 方形' },
    { value: '2x3', label: '2:3 竖版' },
    { value: '3x2', label: '3:2 横版' },
    { value: '3x4', label: '3:4 竖版' },
    { value: '4x3', label: '4:3 横版' },
    { value: '4x5', label: '4:5 竖版' },
    { value: '5x4', label: '5:4 横版' },
    { value: '9x16', label: '9:16 竖版' },
    { value: '16x9', label: '16:9 横版' },
    { value: '21x9', label: '21:9 超宽' },
];

/** 支持分辨率档位的 2.6 型号（``-1k`` 除外）。 */
const GPT_IMAGE_26_RESOLUTION_MODEL_IDS = GPT_IMAGE_26_MODEL_IDS.filter(
    (id) => id !== GPT_IMAGE_26_1K_MODEL_ID
);

function isGPTImage26ModelId(modelId) {
    return GPT_IMAGE_26_MODEL_IDS.indexOf(
        String(modelId || '').trim().toLowerCase()) >= 0;
}

/** The verified ``-1k`` channel of the family. */
function isGPTImage261KModelId(modelId) {
    return String(modelId || '').trim().toLowerCase() === GPT_IMAGE_26_1K_MODEL_ID;
}

/**
 * Whether the 2.6 model accepts a ratio **and** a resolution tier
 * (OpenTu model-config.ts:118-120 ``supportsGPTImage26Resolution``).
 */
function supportsGPTImage26Resolution(modelId) {
    return isGPTImage26ModelId(modelId) && !isGPTImage261KModelId(modelId);
}

/** GPT Image 2.5 全部模型 ID */
const GPT_IMAGE_25_ALL_MODEL_IDS = [
  ...GPT_IMAGE_25_EXTENDED_MODEL_IDS,
  ...GPT_IMAGE_25_MODEL_IDS,
];

function isGPTImage25ModelId(modelId) {
  return /^(?:gpt-?)?image-?2\.5(?:[-.]|$)/i.test(modelId.trim());
}

function isGPTImage2ModelId(modelId) {
    const id = String(modelId || '').trim();
    // GPT Image 2.6 是独立的渠道型号，不属于 GPT Image 2 家族。
    if (isGPTImage26ModelId(id)) return false;
    // OpenTu 的正则是 `(?:-|$)`（model-config.ts:2145）——"gpt-image-2.6"
    // 里的 "." 不是家族分隔符，所以它同样不属于 GPT Image 2 家族。
    return (
        /^(?:gpt-?)?image-?2(?:-|$)/i.test(id) &&
        !isGPTImage25ModelId(id)
    );
}

/** 所有 GPT 图片模型 ID */
const GPT_IMAGE_MODEL_IDS = [
  ...GPT_IMAGE_2_MODEL_IDS,
  ...GPT_IMAGE_25_MODEL_IDS,
  ...GPT_IMAGE_26_MODEL_IDS,
];

const GEMINI_31_FLASH_IMAGE_MODEL_IDS = ['gemini-3.1-flash-image-preview'];
const GEMINI_NANO_BANANA_21_MODEL_ID = 'gemini-nano-banana-2.1';
const GEMINI_NANO_BANANA_3_MODEL_ID = 'gemini-nano-banana-3';

/**
 * Whether a model id carries a resolution tier suffix ("-2k", "_4k").
 * OpenTu reads the tier from the id
 * (``utils/gemini-image-size.ts:47-52``), so such a model is the same
 * model as its tier-less sibling.
 */
function isGeminiTierSuffixedModelId(modelId) {
  return /(?:-|_)(1k|2k|4k)(?:-|_|$)/i.test(String(modelId || '').trim());
}

/**
 * The tier-less base id of a Gemini model, so a tier-suffixed model and
 * its sibling can be compared.
 */
function geminiBaseModelId(modelId) {
  return String(modelId || '')
    .trim()
    .toLowerCase()
    .replace(/(?:-|_)(1k|2k|4k)(?=-|_|$)/i, '');
}

/** Gemini 图片模型 ID（支持完整尺寸） */
const GEMINI_IMAGE_MODEL_IDS = magpieCatalogIdsByVendor("google");
const GEMINI_IMAGE_MODEL_IDS_EXCLUDING_FLASH31 = GEMINI_IMAGE_MODEL_IDS.filter(
    (id) => !GEMINI_31_FLASH_IMAGE_MODEL_IDS.includes(id) && id !== GEMINI_NANO_BANANA_21_MODEL_ID && id !== GEMINI_NANO_BANANA_3_MODEL_ID
);

const VIDEO_PARAMS = [
  ...([
    {
      id: 'negative_prompt',
      label: '负向提示词',
      valueType: 'string',
    },
    {
      id: 'generate_audio',
      label: '生成音频',
      valueType: 'enum',
      control: 'switch',
      options: [{ value: 'true', label: '开启' }, { value: 'false', label: '关闭' }],
    },
    {
      id: 'seed',
      label: '随机种子',
      valueType: 'number',
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      step: 1,
      integer: true,
    },
    {
      id: 'person_generation',
      label: '人物生成',
      valueType: 'enum',
      options: [
        { value: 'dont_allow', label: '不允许' },
        { value: 'allow_adult', label: '仅成年人' },
        { value: 'allow_all', label: '允许所有' },
      ],
    },
  ]).map((param) => ({
    ...param,
    advanced: true,
    compatibleModels: ['veo3.1'],
    modelType: 'video',
  })),
  // Veo 系列时长参数（只有 8 秒，包括标清和 4K）
  {
    id: 'duration',
    label: '视频时长',
    shortLabel: '时长',
    description: '生成视频的时长（秒）',
    valueType: 'enum',
    options: [{ value: '8', label: '8秒' }],
    defaultValue: '8',
    compatibleModels: ALL_VEO_MODEL_IDS,
    modelType: 'video',
  },
  // Sora 2 时长参数（10/15 秒）
  {
    id: 'duration',
    label: '视频时长',
    shortLabel: '时长',
    description: '生成视频的时长（秒）',
    valueType: 'enum',
    options: [
      { value: '10', label: '10秒' },
      { value: '15', label: '15秒' },
    ],
    defaultValue: '10',
    compatibleModels: SORA_2_MODEL_IDS,
    modelType: 'video',
  },
  // Sora 2 Pro 时长参数（10/15/25 秒）
  {
    id: 'duration',
    label: '视频时长',
    shortLabel: '时长',
    description: '生成视频的时长（秒）',
    valueType: 'enum',
    options: [
      { value: '10', label: '10秒' },
      { value: '15', label: '15秒' },
      { value: '25', label: '25秒' },
    ],
    defaultValue: '10',
    compatibleModels: SORA_2_PRO_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: SORA_MODE_PARAM_ID,
    label: '调用方式',
    shortLabel: '方式',
    description: '切换 Sora 的前端时长方案',
    valueType: 'enum',
    options: [
      { value: 'web', label: '网页' },
      { value: 'api', label: 'API' },
    ],
    defaultValue: 'web',
    compatibleModels: [...SORA_2_MODEL_IDS, ...SORA_2_PRO_MODEL_IDS],
    modelType: 'video',
  },
  // Veo 标清和 Sora 2 尺寸参数（720p）
  {
    id: 'size',
    label: '视频尺寸',
    shortLabel: '尺寸',
    description: '生成视频的分辨率',
    valueType: 'enum',
    options: [
      { value: '1280x720', label: '横屏 16:9 (1280x720)' },
      { value: '720x1280', label: '竖屏 9:16 (720x1280)' },
    ],
    defaultValue: '1280x720',
    compatibleModels: [
      ...VEO_MODEL_IDS,
      ...SORA_2_MODEL_IDS,
      ...SORA_2_FIXED_MODEL_IDS,
    ],
    modelType: 'video',
  },
  // Veo 4K 尺寸参数（4K 分辨率）
  {
    id: 'size',
    label: '视频尺寸',
    shortLabel: '尺寸',
    description: '生成视频的分辨率',
    valueType: 'enum',
    options: [
      { value: '3840x2160', label: '4K横屏 16:9 (3840x2160)' },
      { value: '2160x3840', label: '4K竖屏 9:16 (2160x3840)' },
    ],
    defaultValue: '3840x2160',
    compatibleModels: VEO_4K_MODEL_IDS,
    modelType: 'video',
  },
  // Sora 2 Pro 尺寸参数（含高清）
  {
    id: 'size',
    label: '视频尺寸',
    shortLabel: '尺寸',
    description: '生成视频的分辨率',
    valueType: 'enum',
    options: [
      { value: '1280x720', label: '横屏 16:9 (1280x720)' },
      { value: '720x1280', label: '竖屏 9:16 (720x1280)' },
      { value: '1792x1024', label: '高清横屏 (1792x1024)' },
      { value: '1024x1792', label: '高清竖屏 (1024x1792)' },
    ],
    defaultValue: '1280x720',
    compatibleModels: SORA_2_PRO_MODEL_IDS,
    modelType: 'video',
  },
  // Seedance 时长参数（5/10 秒）
  {
    id: 'duration',
    label: '视频时长',
    shortLabel: '时长',
    description: '生成视频的时长（秒）',
    valueType: 'enum',
    options: [
      { value: '5', label: '5秒' },
      { value: '10', label: '10秒' },
    ],
    defaultValue: '5',
    compatibleModels: SEEDANCE_MODEL_IDS,
    modelType: 'video',
  },
  // Seedance 2.0 时长参数（官方 JSON 接口：4-12 秒）
  {
    id: 'duration',
    label: '视频时长',
    shortLabel: '时长',
    description: '生成视频的时长（秒）',
    valueType: 'enum',
    options: Array.from({ length: 9 }, (_, index) => {
      const value = String(index + 4);
      return { value, label: `${value}秒` };
    }),
    defaultValue: '5',
    compatibleModels: SEEDANCE_2_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'watermark',
    label: '视频水印',
    description: '视频水印',
    valueType: 'enum',
    options: [
      { value: 'false', label: '关闭' },
      { value: 'true', label: '开启' },
    ],
    defaultValue: 'false',
    compatibleModels: [SEEDANCE_25_MODEL_ID],
    modelType: 'video',
  },
  {
    id: 'output_format',
    label: '输出格式',
    description: '输出格式',
    valueType: 'enum',
    options: [
      { value: 'mp4', label: 'MP4' },
      { value: 'mov', label: 'MOV' },
    ],
    defaultValue: 'mp4',
    compatibleModels: [SEEDANCE_25_MODEL_ID],
    modelType: 'video',
  },
  // Seedance 分辨率参数（480p/720p/1080p）
  {
    id: 'size',
    label: '视频分辨率',
    shortLabel: '分辨率',
    description: '生成视频的分辨率',
    valueType: 'enum',
    options: [
      { value: '1080p', label: '1080p' },
      { value: '720p', label: '720p' },
      { value: '480p', label: '480p' },
    ],
    defaultValue: '720p',
    compatibleModels: SEEDANCE_MODEL_IDS,
    modelType: 'video',
  },
  // Seedance 2.0 官方 JSON 接口将分辨率与比例作为独立字段。
  {
    id: 'size',
    label: '视频分辨率',
    shortLabel: '分辨率',
    description: 'Seedance resolution',
    valueType: 'enum',
    options: [
      { value: '1080p', label: '1080p' },
      { value: '720p', label: '720p' },
      { value: '480p', label: '480p' },
    ],
    defaultValue: '720p',
    compatibleModels: SEEDANCE_2_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'ratio',
    label: '视频比例',
    shortLabel: '比例',
    description: 'Seedance 2.0 ratio',
    valueType: 'enum',
    options: [
      { value: '16:9', label: '16:9 横屏' },
      { value: '4:3', label: '4:3 横屏' },
      { value: '1:1', label: '1:1 方形' },
      { value: '3:4', label: '3:4 竖屏' },
      { value: '9:16', label: '9:16 竖屏' },
      { value: '21:9', label: '21:9 超宽' },
      { value: 'adaptive', label: '自适应' },
    ],
    defaultValue: '16:9',
    compatibleModels: SEEDANCE_2_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'generate_audio',
    label: '生成音频',
    shortLabel: '音频',
    description: '是否为 Seedance 2.0 生成同步音频',
    valueType: 'enum',
    options: [
      { value: 'true', label: '开启' },
      { value: 'false', label: '关闭' },
    ],
    defaultValue: 'true',
    compatibleModels: SEEDANCE_2_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'duration',
    label: '视频时长',
    shortLabel: '时长',
    description: 'MiniMax-H3 视频时长（4-15 秒）',
    valueType: 'enum',
    options: Array.from({ length: 12 }, (_, index) => {
      const value = String(index + 4);
      return { value, label: `${value}秒` };
    }),
    defaultValue: '5',
    compatibleModels: MINIMAX_H3_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'size',
    label: '视频分辨率',
    shortLabel: '分辨率',
    description: 'MiniMax-H3 视频分辨率',
    valueType: 'enum',
    options: [
      { value: '768P', label: '768P' },
      { value: '2K', label: '2K' },
    ],
    defaultValue: '768P',
    compatibleModels: MINIMAX_H3_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'ratio',
    label: '视频比例',
    shortLabel: '比例',
    description: 'MiniMax-H3 输出宽高比',
    valueType: 'enum',
    options: [
      { value: '21:9', label: '21:9 超宽' },
      { value: '16:9', label: '16:9 横屏' },
      { value: '4:3', label: '4:3 横屏' },
      { value: '1:1', label: '1:1 方形' },
      { value: '3:4', label: '3:4 竖屏' },
      { value: '9:16', label: '9:16 竖屏' },
      { value: 'adaptive', label: '自适应' },
    ],
    defaultValue: '16:9',
    compatibleModels: MINIMAX_H3_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'prompt_enhancement',
    label: '提示词增强',
    shortLabel: '增强',
    description: '使用 H3 Context IR 增强视频提示词',
    valueType: 'enum',
    options: [
      { value: 'true', label: '开启' },
      { value: 'false', label: '关闭' },
    ],
    control: 'switch',
    defaultValue: 'false',
    compatibleModels: MINIMAX_H3_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'seed',
    label: '随机种子',
    shortLabel: 'Seed',
    description: 'Seedance 2.0 seed，留空则由上游决定',
    valueType: 'number',
    step: 1,
    integer: true,
    compatibleModels: SEEDANCE_20_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'camera_fixed',
    label: '固定镜头',
    shortLabel: '镜头',
    description: 'Seedance 2.0 camera_fixed',
    valueType: 'enum',
    options: [
      { value: 'true', label: '开启' },
      { value: 'false', label: '关闭' },
    ],
    compatibleModels: SEEDANCE_20_MODEL_IDS,
    modelType: 'video',
  },
  // Seedance 宽高比参数
  {
    id: 'aspect_ratio',
    label: '视频比例',
    shortLabel: '比例',
    description: '生成视频的宽高比',
    valueType: 'enum',
    options: [
      { value: '16:9', label: '16:9 横屏' },
      { value: '9:16', label: '9:16 竖屏' },
      { value: '1:1', label: '1:1 方形' },
      { value: '4:3', label: '4:3 横屏' },
      { value: '3:4', label: '3:4 竖屏' },
      { value: '21:9', label: '21:9 超宽' },
      { value: 'keep_ratio', label: '保持上传比例' },
      { value: 'adaptive', label: '自适应' },
    ],
    defaultValue: '16:9',
    compatibleModels: SEEDANCE_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'duration',
    label: '视频时长',
    shortLabel: '时长',
    description:
      'HappyHorse 视频时长（3-15 秒整数；Video Edit 跟随输入视频，不支持此参数）',
    valueType: 'enum',
    options: [
      { value: '3', label: '3秒' },
      { value: '4', label: '4秒' },
      { value: '5', label: '5秒' },
      { value: '6', label: '6秒' },
      { value: '7', label: '7秒' },
      { value: '8', label: '8秒' },
      { value: '9', label: '9秒' },
      { value: '10', label: '10秒' },
      { value: '11', label: '11秒' },
      { value: '12', label: '12秒' },
      { value: '13', label: '13秒' },
      { value: '14', label: '14秒' },
      { value: '15', label: '15秒' },
    ],
    defaultValue: '5',
    compatibleModels: [
      'happyhorse-1.0-i2v',
      'happyhorse-1.0-r2v',
      'happyhorse-1.0-t2v',
    ],
    modelType: 'video',
  },
  {
    id: 'size',
    label: '视频分辨率',
    shortLabel: '分辨率',
    description: 'HappyHorse parameters.resolution，支持 720P / 1080P',
    valueType: 'enum',
    options: [
      { value: '1080P', label: '1080P' },
      { value: '720P', label: '720P' },
    ],
    defaultValue: '1080P',
    compatibleModels: HAPPYHORSE_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'ratio',
    label: '视频比例',
    shortLabel: '比例',
    description: 'HappyHorse 输出宽高比；I2V 跟随首帧，Video Edit 不支持',
    valueType: 'enum',
    options: [
      { value: '16:9', label: '16:9 横屏' },
      { value: '9:16', label: '9:16 竖屏' },
      { value: '1:1', label: '1:1 方形' },
      { value: '4:3', label: '4:3 横屏' },
      { value: '3:4', label: '3:4 竖屏' },
    ],
    defaultValue: '16:9',
    compatibleModels: HAPPYHORSE_RATIO_MODEL_IDS,
    modelType: 'video',
  },
  {
    id: 'watermark',
    label: '水印',
    shortLabel: '水印',
    description: '是否添加 Happy Horse 水印；项目默认关闭',
    valueType: 'enum',
    options: [
      { value: 'true', label: '开启' },
      { value: 'false', label: '关闭' },
    ],
    defaultValue: 'false',
    compatibleModels: HAPPYHORSE_MODEL_IDS,
    compatibleTags: ['happyhorse'],
    modelType: 'video',
  },
  {
    id: 'seed',
    label: '随机种子',
    shortLabel: 'Seed',
    description: '0 到 2147483647 的整数，留空则由接口随机生成',
    valueType: 'number',
    min: 0,
    max: 2147483647,
    step: 1,
    integer: true,
    compatibleModels: HAPPYHORSE_MODEL_IDS,
    compatibleTags: ['happyhorse'],
    modelType: 'video',
  },
  {
    id: 'audio_setting',
    label: '声音控制',
    shortLabel: '声音',
    description: '仅 Video Edit 支持；origin 表示保留原视频音频',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'origin', label: '保留原音频' },
    ],
    defaultValue: 'auto',
    compatibleModels: ['happyhorse-1.0-video-edit'],
    modelType: 'video',
  },
  {
    id: 'duration',
    label: '视频时长',
    shortLabel: '时长',
    description: '生成视频的时长（秒）',
    valueType: 'enum',
    options: [
      { value: '5', label: '5秒' },
      { value: '10', label: '10秒' },
    ],
    defaultValue: '5',
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'size',
    label: '视频尺寸',
    shortLabel: '尺寸',
    description: '生成视频的画面比例',
    valueType: 'enum',
    options: [
      { value: '1280x720', label: '横屏 16:9 (1280x720)' },
      { value: '720x1280', label: '竖屏 9:16 (720x1280)' },
      { value: '1024x1024', label: '方形 1:1 (1024x1024)' },
    ],
    defaultValue: '1280x720',
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'model_name',
    label: 'Kling 版本',
    shortLabel: '版本',
    description: 'Kling 标准视频能力的执行版本',
    valueType: 'enum',
    options: [
      { value: 'kling-v3', label: 'V3' },
      { value: 'kling-v2-6', label: 'V2.6' },
      { value: 'kling-v2-1', label: 'V2.1' },
      { value: 'kling-v1-6', label: 'V1.6' },
      { value: 'kling-v1-5', label: 'V1.5' },
    ],
    defaultValue: 'kling-v1-6',
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'klingAction2',
    label: 'Kling 模式',
    shortLabel: '模式',
    description: '显式指定文生视频或图生视频；留空则自动判断',
    valueType: 'enum',
    options: [
      { value: 'text2video', label: '文生视频' },
      { value: 'image2video', label: '图生视频' },
    ],
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'mode',
    label: '生成模式',
    shortLabel: '表现',
    description: 'Kling 生成模式',
    valueType: 'enum',
    options: [
      { value: 'std', label: 'std 高性能' },
      { value: 'pro', label: 'pro 高表现' },
    ],
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'cfg_scale',
    label: '自由度',
    shortLabel: 'CFG',
    description: '取值范围 0 到 1，值越大相关性越强',
    valueType: 'number',
    min: 0,
    max: 1,
    step: 0.01,
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'negative_prompt',
    label: '负向提示词',
    shortLabel: '负向',
    description: '可选，补充不希望出现的内容',
    valueType: 'string',
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'camera_control_type',
    label: '运镜协议',
    shortLabel: '协议',
    description: 'camera_control.type，常用值如 simple',
    valueType: 'string',
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'camera_horizontal',
    label: '水平运镜',
    shortLabel: '水平',
    description: '取值范围 -10 到 10，且必须为整数',
    valueType: 'number',
    min: -10,
    max: 10,
    step: 1,
    integer: true,
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'camera_vertical',
    label: '垂直运镜',
    shortLabel: '垂直',
    description: '取值范围 -10 到 10，且必须为整数',
    valueType: 'number',
    min: -10,
    max: 10,
    step: 1,
    integer: true,
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'camera_pan',
    label: '水平摇镜',
    shortLabel: 'Pan',
    description: '取值范围 -10 到 10，且必须为整数',
    valueType: 'number',
    min: -10,
    max: 10,
    step: 1,
    integer: true,
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'camera_tilt',
    label: '垂直摇镜',
    shortLabel: 'Tilt',
    description: '取值范围 -10 到 10，且必须为整数',
    valueType: 'number',
    min: -10,
    max: 10,
    step: 1,
    integer: true,
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'camera_roll',
    label: '旋转运镜',
    shortLabel: 'Roll',
    description: '取值范围 -10 到 10，且必须为整数',
    valueType: 'number',
    min: -10,
    max: 10,
    step: 1,
    integer: true,
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
  {
    id: 'camera_zoom',
    label: '变焦',
    shortLabel: 'Zoom',
    description: '取值范围 -10 到 10，且必须为整数',
    valueType: 'number',
    min: -10,
    max: 10,
    step: 1,
    integer: true,
    compatibleModels: ['kling_video'],
    modelType: 'video',
  },
];

const AUDIO_PARAMS = [
  {
    id: 'sunoAction',
    label: 'Suno 动作',
    shortLabel: '动作',
    description: '选择生成音乐还是歌词',
    valueType: 'enum',
    options: [
      { value: 'lyrics', label: '生成歌词' },
      { value: 'music', label: '生成音乐' },
    ],
    defaultValue: 'lyrics',
    compatibleModels: ['suno_music'],
    compatibleTags: ['suno', 'audio', 'music'],
    modelType: 'audio',
  },
  {
    id: 'mv',
    label: 'Suno 版本',
    shortLabel: '版本',
    description: 'Suno 音乐生成版本',
    valueType: 'enum',
    options: [
      { value: 'chirp-v6', label: 'v6（默认，均衡）' },
      { value: 'chirp-v6-wild', label: 'v6 Wild（风格更奔放）' },
      { value: 'chirp-v6-mini', label: 'v6 Mini（更快）' },
    ],
    defaultValue: 'chirp-v6',
    compatibleModels: ['suno_music'],
    compatibleTags: ['suno', 'audio', 'music'],
    modelType: 'audio',
  },
  {
    id: 'title',
    label: '歌曲标题',
    shortLabel: '标题',
    description: '可选，设置歌曲标题',
    valueType: 'string',
    compatibleModels: ['suno_music'],
    compatibleTags: ['suno', 'audio', 'music'],
    modelType: 'audio',
  },
  {
    id: 'tags',
    label: '风格标签',
    shortLabel: '风格',
    description: '可选，使用逗号分隔多个风格标签',
    valueType: 'string',
    compatibleModels: ['suno_music'],
    compatibleTags: ['suno', 'audio', 'music'],
    modelType: 'audio',
  },
  {
    id: 'instrumental',
    label: '纯音乐',
    shortLabel: '纯音乐',
    description: '只生成乐器演奏，不生成演唱人声',
    valueType: 'enum',
    options: [
      { value: 'false', label: '可包含人声' },
      { value: 'true', label: '仅纯音乐' },
    ],
    defaultValue: 'false',
    compatibleModels: ['suno_music'],
    compatibleTags: ['suno', 'audio', 'music'],
    modelType: 'audio',
  },
  {
    id: 'continueSource',
    label: '续写来源',
    shortLabel: '续写',
    description: '选择普通续写还是基于上传音频续写',
    valueType: 'enum',
    options: [
      { value: 'clip', label: '已有 clip' },
      { value: 'upload', label: '上传音频' },
    ],
    compatibleModels: ['suno_music'],
    compatibleTags: ['suno', 'audio', 'music'],
    modelType: 'audio',
  },
  {
    id: 'continueClipId',
    label: '续写 Clip ID',
    shortLabel: 'Clip',
    description: '续写已有歌曲时填写 clip ID',
    valueType: 'string',
    compatibleModels: ['suno_music'],
    compatibleTags: ['suno', 'audio', 'music'],
    modelType: 'audio',
  },
  {
    id: 'continueAt',
    label: '续写起点秒数',
    shortLabel: '起点',
    description: '从第几秒开始续写',
    valueType: 'number',
    compatibleModels: ['suno_music'],
    compatibleTags: ['suno', 'audio', 'music'],
    modelType: 'audio',
  },
];

const IMAGE_PARAMS = [
  ...(
    [
      {
        id: 'output_format',
        label: '输出格式',
        description: 'PNG 无损；JPEG 文件较小、不支持透明；WebP 支持透明。',
        valueType: 'enum',
        options: [
          { value: 'png', label: 'PNG' },
          { value: 'jpeg', label: 'JPEG' },
          { value: 'webp', label: 'WebP' },
        ],
      },
      {
        id: 'output_compression',
        label: '压缩质量',
        description: '仅 JPEG / WebP 生效，0–100；数值越高画质越好，文件通常越大。',
        valueType: 'number',
        min: 0,
        max: 100,
        step: 1,
        integer: true,
      },
      {
        id: 'moderation',
        label: '内容审核',
        description: '自动使用默认审核；低采用较宽松的过滤，仍需遵守平台规则。',
        valueType: 'enum',
        options: [
          { value: 'auto', label: '自动' },
          { value: 'low', label: '低' },
        ],
      },
      {
        id: 'user',
        label: '用户标识',
        description: '可选，用于识别终端用户和安全审计，不影响画面；请勿填写敏感信息。',
        valueType: 'string',
      },
    ]
  ).map((param) => ({
    ...param,
    advanced: true,
    compatibleModels: [
      ...GPT_IMAGE_25_ALL_MODEL_IDS,
      ...GPT_IMAGE_26_MODEL_IDS,
    ],
    modelType: 'image',
  })),
  // GPT Image 2 模型尺寸
  {
    id: 'size',
    label: '图片比例',
    shortLabel: '比例',
    valueType: 'enum',
    options: FLUX_3_IMAGE_ASPECT_RATIOS.map((ratio) => ({
      value: ratio.replace(':', 'x'),
      label: ratio === 'auto' ? '自动' : ratio,
    })),
    defaultValue: 'auto',
    compatibleModels: [FLUX_3_IMAGE_MODEL_ID],
    modelType: 'image',
  },
  {
    id: 'resolution',
    label: '图片分辨率',
    shortLabel: '分辨率',
    description: 'Tuzi 输出档位，实际宽高随比例和上游渠道变化',
    valueType: 'enum',
    options: TUZI_FLUX_3_IMAGE_RESOLUTIONS.map((value) => ({ value, label: value.toUpperCase() })),
    defaultValue: '1k',
    compatibleModels: [FLUX_3_IMAGE_MODEL_ID],
    modelType: 'image',
  },
  {
    id: 'size',
    label: '图片尺寸',
    shortLabel: '尺寸',
    description: '生成图片的尺寸比例',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: '1x1', label: '1:1 方形' },
      { value: '2x3', label: '2:3 竖版' },
      { value: '3x2', label: '3:2 横版' },
      { value: '3x4', label: '3:4 竖版' },
      { value: '4x3', label: '4:3 横版' },
      { value: '4x5', label: '4:5 竖版' },
      { value: '5x4', label: '5:4 横版' },
      { value: '9x16', label: '9:16 竖版' },
      { value: '16x9', label: '16:9 横版' },
      { value: '21x9', label: '21:9 超宽' },
    ],
    defaultValue: 'auto',
    compatibleModels: GPT_IMAGE_2_MODEL_IDS,
    modelType: 'image',
  },
  // GPT Image 2.5 官方像素尺寸
  {
    id: 'size',
    label: '图片尺寸',
    shortLabel: '尺寸',
    description: '生成图片的官方像素尺寸',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: '1024x1024', label: '1024x1024' },
      { value: '1024x1536', label: '1024x1536' },
      { value: '1536x1024', label: '1536x1024' },
    ],
    defaultValue: 'auto',
    compatibleModels: GPT_IMAGE_25_MODEL_IDS,
    modelType: 'image',
  },
  // GPT Image 2.6 —— 整个家族共用同一套参数
  //
  // ``-1k`` 是已验证的渠道型号：只认六个已验证尺寸，用提示词请求 GIF，
  // 保留 legacy ``response_format``。其余三个型号支持比例 + 分辨率档位，
  // 并且会拒绝 legacy ``response_format``（官方上游回
  // ``unknown_parameter``）。
  {
    id: 'size',
    label: '图片尺寸',
    shortLabel: '尺寸',
    description: '选择请求比例，实际像素以返回图片为准；GIF 建议使用自动尺寸，并在提示词中描述动效。',
    valueType: 'enum',
    options: GPT_IMAGE_26_SIZE_OPTIONS,
    defaultValue: 'auto',
    compatibleModels: [GPT_IMAGE_26_1K_MODEL_ID],
    modelType: 'image',
  },
  {
    id: 'size',
    label: '图片比例',
    shortLabel: '比例',
    description: '与图片分辨率组合决定输出像素尺寸；实际像素以返回图片为准。',
    valueType: 'enum',
    options: GPT_IMAGE_26_RASTER_SIZE_OPTIONS,
    defaultValue: 'auto',
    compatibleModels: GPT_IMAGE_26_RESOLUTION_MODEL_IDS,
    modelType: 'image',
  },
  {
    id: 'resolution',
    label: '图片分辨率',
    shortLabel: '分辨率',
    description: '与图片比例组合请求；4K 为渠道档位，实际像素以返回原图为准。',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: '1k', label: '1K' },
      { value: '2k', label: '2K' },
      { value: '4k', label: '4K' },
    ],
    defaultValue: 'auto',
    compatibleModels: GPT_IMAGE_26_RESOLUTION_MODEL_IDS,
    modelType: 'image',
  },
  {
    id: 'gpt_image_26_output',
    label: '输出类型',
    description: 'GIF 使用参数请求，default 分组也可使用；SVG 需官方 / 官方优惠分组。此选项不会切换分组。',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'gif_official', label: 'GIF' },
      { value: 'svg', label: 'SVG' },
    ],
    defaultValue: 'auto',
    compatibleModels: GPT_IMAGE_26_RESOLUTION_MODEL_IDS,
    modelType: 'image',
  },
  {
    id: 'gpt_image_26_output',
    label: '输出类型',
    description: '提示词写“生成 GIF 图”即可生成动图；该渠道仅接入提示词 GIF。',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'gif', label: 'GIF' },
    ],
    defaultValue: 'auto',
    compatibleModels: [GPT_IMAGE_26_1K_MODEL_ID],
    modelType: 'image',
  },
  {
    id: 'frame_count',
    label: 'GIF 帧数',
    description: '仅 GIF 生效；留空使用渠道默认值，实际帧数以返回文件为准。',
    valueType: 'number',
    min: 1,
    step: 1,
    integer: true,
    advanced: true,
    compatibleModels: GPT_IMAGE_26_RESOLUTION_MODEL_IDS,
    modelType: 'image',
  },
  {
    id: 'svg_model',
    label: 'SVG 编写模型',
    description: '仅 SVG 生效；渠道示例使用 gpt-5.5，其他模型需确认渠道支持。',
    valueType: 'string',
    defaultValue: 'gpt-5.5',
    advanced: true,
    compatibleModels: GPT_IMAGE_26_RESOLUTION_MODEL_IDS,
    modelType: 'image',
  },
  // GPT Image 2 分辨率档位（由 adapter 结合宽高比映射为官方像素 size）
  {
    id: 'resolution',
    label: '图片分辨率',
    shortLabel: '分辨率',
    description: '选择 1K / 2K / 4K 输出档位',
    valueType: 'enum',
    options: [
      { value: '1k', label: '1K' },
      { value: '2k', label: '2K' },
      { value: '4k', label: '4K' },
    ],
    defaultValue: '1k',
    compatibleModels: GPT_IMAGE_2_MODEL_IDS.filter(
      (modelId) => !GPT_IMAGE_25_EXTENDED_MODEL_IDS.includes(modelId)
    ),
    modelType: 'image',
  },
  {
    id: 'resolution',
    label: '图片分辨率',
    shortLabel: '分辨率',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: '1k', label: '1K' },
      { value: '2k', label: '2K' },
      { value: '4k', label: '4K' },
    ],
    defaultValue: 'auto',
    compatibleModels: GPT_IMAGE_25_EXTENDED_MODEL_IDS,
    modelType: 'image',
  },
  // GPT Image 官方画质参数
  {
    id: 'quality',
    label: '画质',
    shortLabel: '画质',
    description: '选择 GPT Image 官方画质',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'low', label: '快速' },
      { value: 'medium', label: '标准' },
      { value: 'high', label: '高清' },
    ],
    defaultValue: 'auto',
    compatibleModels: GPT_IMAGE_MODEL_IDS.filter(
      (modelId) =>
        modelId !== 'gpt-image-2.5' &&
        modelId !== 'gpt-image-2.5-vip' &&
        modelId !== 'gpt-image-2.5-sunburst' &&
        modelId !== 'gpt-image-2.5-flare'
    ),
    modelType: 'image',
  },
  // GPT Image 2.5 画质选项最高开放到 xhigh
  {
    id: 'quality',
    label: '画质',
    shortLabel: '画质',
    description: '选择 GPT Image 2.5 官方画质',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'low', label: '快速' },
      { value: 'medium', label: '标准' },
      { value: 'high', label: '高清' },
      { value: 'xhigh', label: '超高清' },
    ],
    defaultValue: 'auto',
    compatibleModels: [
      'gpt-image-2.5',
      'gpt-image-2.5-vip',
      'gpt-image-2.5-sunburst',
      'gpt-image-2.5-flare',
    ],
    modelType: 'image',
  },
  {
    id: 'background',
    label: '图片背景',
    shortLabel: '背景',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'transparent', label: '透明' },
      { value: 'opaque', label: '不透明' },
    ],
    defaultValue: 'auto',
    compatibleModels: [
      ...GPT_IMAGE_25_EXTENDED_MODEL_IDS,
      ...GPT_IMAGE_25_MODEL_IDS,
      ...GPT_IMAGE_26_MODEL_IDS,
    ],
    modelType: 'image',
  },
  {
    id: 'background',
    label: '图片背景',
    shortLabel: '背景',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'opaque', label: '不透明' },
    ],
    defaultValue: 'auto',
    compatibleModels: GPT_IMAGE_2_MODEL_IDS.filter(
      (modelId) => !GPT_IMAGE_25_EXTENDED_MODEL_IDS.includes(modelId)
    ),
    modelType: 'image',
  },
  // 参考图保真度（仅参考图编辑生效）
  {
    id: 'input_fidelity',
    label: '参考图保真度',
    description: '仅参考图编辑生效；高保真度更注重保留原图细节，需渠道支持。',
    valueType: 'enum',
    options: [
      { value: 'low', label: '低' },
      { value: 'high', label: '高' },
    ],
    advanced: true,
    compatibleModels: [
      ...GPT_IMAGE_25_ALL_MODEL_IDS,
      ...GPT_IMAGE_26_MODEL_IDS,
    ],
    modelType: 'image',
  },
  // 随机种子
  //
  // OpenTu 把 seed 放在 ``GenerationParams`` 上
  // （``core.types.ts:221``），并在回填时一起恢复
  // （``utils/image-task-prefill.ts:286``）；「换一个」会把它丢掉，
  // 好让上游重新随机（``buildImageRerollPrefillData``，
  // ``image-task-prefill.ts:374-386``）。
  //
  // Magpie 之前既没有这个参数项，恢复的时候也把它当数字丢掉了 ——
  // 用户填了种子，再次生成却拿到另一张图。现在它是一等参数，
  // 回填时保留、提交时下发（``magpie/image_params.py`` 的
  // ``resolve_seed``）。
  {
    id: 'seed',
    label: '随机种子',
    shortLabel: '种子',
    description: '0–2147483647 的整数；留空则由上游随机生成。相同种子可复现相同结果。',
    valueType: 'number',
    min: 0,
    max: 2147483647,
    step: 1,
    integer: true,
    advanced: true,
    compatibleModels: [
      ...GPT_IMAGE_MODEL_IDS,
      ...SEEDREAM_IMAGE_MODEL_IDS,
      ...GEMINI_IMAGE_MODEL_IDS,
    ],
    modelType: 'image',
  },
  // Gemini 图片模型尺寸（支持完整尺寸）
  {
    id: 'size',
    label: '图片尺寸',
    shortLabel: '尺寸',
    description: '生成图片的尺寸比例',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: '1x1', label: '1:1 方形' },
      { value: '16x9', label: '16:9 横版' },
      { value: '9x16', label: '9:16 竖版' },
      { value: '3x2', label: '3:2 横版' },
      { value: '2x3', label: '2:3 竖版' },
      { value: '4x3', label: '4:3 横版' },
      { value: '3x4', label: '3:4 竖版' },
      { value: '5x4', label: '5:4 横版' },
      { value: '4x5', label: '4:5 竖版' },
      { value: '21x9', label: '21:9 超宽' },
    ],
    defaultValue: 'auto',
    compatibleModels: GEMINI_IMAGE_MODEL_IDS_EXCLUDING_FLASH31,
    modelType: 'image',
  },
  // Gemini 3.1 Flash / Nano Banana 2.1 图片模型尺寸（支持扩展极端宽高比）
  {
    id: 'size',
    label: '图片尺寸',
    shortLabel: '尺寸',
    description: '生成图片的尺寸比例',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: '1x1', label: '1:1 方形' },
      { value: '1x4', label: '1:4 超长竖版' },
      { value: '4x1', label: '4:1 超长横版' },
      { value: '1x8', label: '1:8 极长竖版' },
      { value: '8x1', label: '8:1 极长横版' },
      { value: '16x9', label: '16:9 横版' },
      { value: '9x16', label: '9:16 竖版' },
      { value: '3x2', label: '3:2 横版' },
      { value: '2x3', label: '2:3 竖版' },
      { value: '4x3', label: '4:3 横版' },
      { value: '3x4', label: '3:4 竖版' },
      { value: '5x4', label: '5:4 横版' },
      { value: '4x5', label: '4:5 竖版' },
      { value: '21x9', label: '21:9 超宽' },
    ],
    defaultValue: 'auto',
    compatibleModels: [
      ...GEMINI_31_FLASH_IMAGE_MODEL_IDS,
      GEMINI_NANO_BANANA_21_MODEL_ID,
      GEMINI_NANO_BANANA_3_MODEL_ID,
    ],
    modelType: 'image',
  },
  // Seedream 图片模型尺寸（支持 8 种宽高比，label 显示具体像素）
  // 实际像素由 adapter 根据 quality(2K/4K) + 宽高比 计算
  {
    id: 'size',
    label: '图片尺寸',
    shortLabel: '尺寸',
    description: '生成图片的尺寸比例',
    valueType: 'enum',
    options: [
      { value: '1x1', label: '1:1 方形 (2048×2048)' },
      { value: '16x9', label: '16:9 横版 (2720×1536)' },
      { value: '9x16', label: '9:16 竖版 (1536×2720)' },
      { value: '3x2', label: '3:2 横版 (2496×1664)' },
      { value: '2x3', label: '2:3 竖版 (1664×2496)' },
      { value: '4x3', label: '4:3 横版 (2368×1776)' },
      { value: '3x4', label: '3:4 竖版 (1776×2368)' },
      { value: '21x9', label: '21:9 超宽 (2688×1152)' },
    ],
    defaultValue: '1x1',
    compatibleModels: SEEDREAM_IMAGE_MODEL_IDS,
    compatibleTags: ['seedream'],
    modelType: 'image',
  },
  // Seedream 4.0/4.5 图片质量（2K/4K）
  {
    id: 'seedream_quality',
    label: '图片质量',
    shortLabel: '质量',
    description: '2K 或 4K 分辨率',
    valueType: 'enum',
    options: [
      { value: '2k', label: '2K' },
      { value: '4k', label: '4K' },
    ],
    defaultValue: '2k',
    compatibleModels: [
      'doubao-seedream-4-0-250828',
      'doubao-seedream-4-5-251128',
    ],
    compatibleTags: [SEEDREAM_4_FAMILY_TAG],
    modelType: 'image',
  },
  // Seedream 5.0 lite 图片质量（2K/3K）
  {
    id: 'seedream_quality',
    label: '图片质量',
    shortLabel: '质量',
    description: '2K 或 3K 分辨率',
    valueType: 'enum',
    options: [
      { value: '2k', label: '2K' },
      { value: '3k', label: '3K' },
    ],
    defaultValue: '2k',
    compatibleModels: ['doubao-seedream-5-0-260128'],
    compatibleTags: [SEEDREAM_5_LITE_FAMILY_TAG],
    modelType: 'image',
  },
  // Seedream 5.0 Pro 图片质量（2K/3K）
  //
  // Pro 有自己的一套画质档位（OpenTu
  // ``constants/model-config.ts:3876-3888``）—— 跟 lite 一样是 2K/3K，
  // 但它是**另一个模型**，参数元数据按家族标签分开声明。
  {
    id: 'seedream_quality',
    label: '图片质量',
    shortLabel: '质量',
    description: '2K 或 3K 分辨率',
    valueType: 'enum',
    options: [
      { value: '2k', label: '2K' },
      { value: '3k', label: '3K' },
    ],
    defaultValue: '2k',
    compatibleModels: ['doubao-seedream-5-0-pro-260628'],
    compatibleTags: [SEEDREAM_5_PRO_FAMILY_TAG],
    modelType: 'image',
  },
  // ── Seedream 5.5 ────────────────────────────────────────────────────
  //
  // 5.5 有自己的原生分辨率档位和独立的比例表（OpenTu
  // ``constants/model-config.ts:3276-3347``）。档位与比例是两个独立的
  // 参数，适配器把它们组合成上游要的像素尺寸。
  {
    id: 'size',
    label: '图片分辨率',
    shortLabel: '分辨率',
    description: '5.5 的原生档位，与下方比例独立组合',
    valueType: 'enum',
    options: [
      { value: '1K', label: '1K（≤261 万像素）' },
      { value: '1.5K', label: '1.5K（≤261 万像素）' },
      { value: '2K', label: '2K（≤463 万像素）' },
    ],
    defaultValue: '2K',
    compatibleModels: [SEEDREAM_55_MODEL_ID],
    compatibleTags: [SEEDREAM_55_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'aspect_ratio',
    label: '图片比例',
    shortLabel: '比例',
    description: '与分辨率档位独立组合',
    valueType: 'enum',
    options: [
      { value: '1x1', label: '1:1 方形' },
      { value: '16x9', label: '16:9 横版' },
      { value: '9x16', label: '9:16 竖版' },
      { value: '3x2', label: '3:2 横版' },
      { value: '2x3', label: '2:3 竖版' },
      { value: '4x3', label: '4:3 横版' },
      { value: '3x4', label: '3:4 竖版' },
      { value: '21x9', label: '21:9 超宽' },
    ],
    defaultValue: '1x1',
    compatibleModels: [SEEDREAM_55_MODEL_ID],
    compatibleTags: [SEEDREAM_55_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'background',
    label: '图片背景',
    shortLabel: '背景',
    description: '透明背景需要 PNG 输出',
    valueType: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'transparent', label: '透明' },
      { value: 'opaque', label: '不透明' },
    ],
    defaultValue: 'auto',
    compatibleModels: [SEEDREAM_55_MODEL_ID],
    compatibleTags: [SEEDREAM_55_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'output_format',
    label: '输出格式',
    shortLabel: '格式',
    description: 'PNG 无损且支持透明；JPEG 文件较小。',
    valueType: 'enum',
    options: [
      { value: 'png', label: 'PNG' },
      { value: 'jpeg', label: 'JPEG' },
    ],
    defaultValue: 'png',
    compatibleModels: [SEEDREAM_55_MODEL_ID],
    compatibleTags: [SEEDREAM_55_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'watermark',
    label: '图片水印',
    shortLabel: '水印',
    description: '默认不带水印',
    valueType: 'enum',
    options: [
      { value: 'false', label: '无水印' },
      { value: 'true', label: '有水印' },
    ],
    defaultValue: 'false',
    compatibleModels: [SEEDREAM_55_MODEL_ID],
    compatibleTags: [SEEDREAM_55_FAMILY_TAG],
    modelType: 'image',
  },
  // ── Seedream 5.5 原生图层拆分 ──────────────────────────────────────
  //
  // 5.5 能把一张图拆成背景 + 前景图层（OpenTu
  // ``services/layer-decomposition/provider.ts:628-666``）。前景图层数
  // 上限 99，文字识别是一个布尔开关。
  {
    id: 'layer_decomposition',
    label: '图层拆分',
    shortLabel: '拆图',
    description: '仅 Seedream 5.5：将参考图拆成背景与前景图层（最多 99 层）',
    valueType: 'enum',
    options: [
      { value: 'false', label: '不拆分' },
      { value: 'true', label: '拆分' },
    ],
    defaultValue: 'false',
    compatibleModels: [SEEDREAM_55_MODEL_ID],
    compatibleTags: [SEEDREAM_55_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'layer_max_layers',
    label: '前景图层数',
    shortLabel: '图层数',
    description: '最多拆分出的前景图层数（1–99）',
    valueType: 'number',
    defaultValue: '16',
    min: 1,
    max: 99,
    step: 1,
    compatibleModels: [SEEDREAM_55_MODEL_ID],
    compatibleTags: [SEEDREAM_55_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'layer_text_recognition',
    label: '文字识别',
    shortLabel: 'OCR',
    description: '在拆出的图层上识别文字',
    valueType: 'enum',
    options: [
      { value: 'false', label: '关闭' },
      { value: 'true', label: '开启' },
    ],
    defaultValue: 'false',
    compatibleModels: [SEEDREAM_55_MODEL_ID],
    compatibleTags: [SEEDREAM_55_FAMILY_TAG],
    modelType: 'image',
  },
  // ── Seedream 5.0 Flash ────────────────────────────────────────────
  //
  // Flash 有自己的一套参数（OpenTu ``constants/model-config.ts:3671-3721``）：
  // 原生档位（1K / 1.5K / 2K）、输出格式、背景、水印和提示词优化。透明背景
  // 必须配一张带透明通道的 PNG 参考图，并使用 PNG 输出。
  {
    id: 'size',
    label: '输出规模',
    shortLabel: '尺寸',
    description: '分辨率档位，实际宽高由模型返回',
    valueType: 'enum',
    options: [
      { value: '1K', label: '1K' },
      { value: '1.5K', label: '1.5K' },
      { value: '2K', label: '2K' },
    ],
    defaultValue: '1K',
    compatibleModels: [SEEDREAM_FLASH_MODEL_ID],
    compatibleTags: [SEEDREAM_FLASH_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'output_format',
    label: '输出格式',
    shortLabel: '格式',
    valueType: 'enum',
    options: [
      { value: 'png', label: 'PNG' },
      { value: 'jpeg', label: 'JPEG' },
    ],
    defaultValue: 'png',
    compatibleModels: [SEEDREAM_FLASH_MODEL_ID],
    compatibleTags: [SEEDREAM_FLASH_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'background',
    label: '背景',
    valueType: 'enum',
    description: '透明背景需要一张带透明通道的 PNG 参考图，并使用 PNG 输出',
    options: [
      { value: 'opaque', label: '不透明' },
      { value: 'transparent', label: '透明' },
    ],
    defaultValue: 'opaque',
    compatibleModels: [SEEDREAM_FLASH_MODEL_ID],
    compatibleTags: [SEEDREAM_FLASH_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'watermark',
    label: '水印',
    shortLabel: '水印',
    valueType: 'enum',
    options: [
      { value: 'false', label: '关闭' },
      { value: 'true', label: '开启' },
    ],
    defaultValue: 'false',
    compatibleModels: [SEEDREAM_FLASH_MODEL_ID],
    compatibleTags: [SEEDREAM_FLASH_FAMILY_TAG],
    modelType: 'image',
  },
  {
    id: 'optimize_prompt_mode',
    label: '提示词优化',
    shortLabel: '优化',
    valueType: 'enum',
    options: [
      { value: 'default', label: '服务默认' },
      { value: 'standard', label: '标准优化' },
    ],
    defaultValue: 'default',
    compatibleModels: [SEEDREAM_FLASH_MODEL_ID],
    compatibleTags: [SEEDREAM_FLASH_FAMILY_TAG],
    modelType: 'image',
  },
  // nano-banana-2 图片质量（1K/2K/4K）- 适用于 gemini-3-pro-image-preview 和 gemini-3.1-flash-image-preview
  {
    id: 'quality',
    label: '图片质量',
    shortLabel: '质量',
    description: '选择图像生成质量（1K/2K/4K）',
    valueType: 'enum',
    options: [
      { value: '1k', label: '1K' },
      { value: '2k', label: '2K' },
      { value: '4k', label: '4K' },
    ],
    defaultValue: '1k',
    compatibleModels: [
      'gemini-3.1-flash-image-preview',
      'gemini-3-pro-image-preview',
      GEMINI_NANO_BANANA_21_MODEL_ID,
    ],
    modelType: 'image',
  },
  {
    id: 'imageSize',
    label: '分辨率',
    shortLabel: '分辨率',
    description: 'Nano Banana 3 分辨率（1K/2K/4K/8K）',
    valueType: 'enum',
    options: [
      { value: '1K', label: '1K' },
      { value: '2K', label: '2K' },
      { value: '4K', label: '4K' },
      { value: '8K', label: '8K' },
    ],
    defaultValue: '1K',
    compatibleModels: [GEMINI_NANO_BANANA_3_MODEL_ID],
    modelType: 'image',
  },
  {
    id: 'thinking',
    label: 'Thinking',
    shortLabel: '思考',
    description: '控制 Nano Banana 2.1 的思考级别',
    valueType: 'enum',
    options: [
      { value: 'minimal', label: '最小' },
      { value: 'medium', label: '标准' },
      { value: 'high', label: '高' },
    ],
    defaultValue: 'medium',
    compatibleModels: [GEMINI_NANO_BANANA_21_MODEL_ID],
    modelType: 'image',
  },
  {
    id: 'mj_ar',
    label: 'MJ 画幅',
    shortLabel: '画幅',
    description: 'Midjourney 长宽比参数 (--ar)',
    valueType: 'enum',
    options: [
      { value: 'default', label: '默认' },
      { value: '1:1', label: '1:1 方形' },
      { value: '16:9', label: '16:9 横版' },
      { value: '9:16', label: '9:16 竖版' },
      { value: '3:2', label: '3:2 横版' },
      { value: '2:3', label: '2:3 竖版' },
      { value: '4:3', label: '4:3 横版' },
      { value: '3:4', label: '3:4 竖版' },
      { value: '5:4', label: '5:4 横版' },
      { value: '4:5', label: '4:5 竖版' },
      { value: '21:9', label: '21:9 超宽' },
    ],
    defaultValue: 'default',
    compatibleModels: [],
    compatibleTags: ['mj', 'midjourney'],
    modelType: 'image',
  },
  {
    id: 'mj_v',
    label: 'MJ 版本',
    shortLabel: '版本',
    description: 'Midjourney 版本参数 (--v)',
    valueType: 'enum',
    options: [
      { value: 'default', label: '默认 (V7)' },
      { value: '8.1', label: 'V8.1' },
      { value: '8', label: 'V8' },
      { value: '7', label: 'V7' },
      { value: '6', label: 'V6' },
    ],
    defaultValue: 'default',
    compatibleModels: [],
    compatibleTags: ['mj', 'midjourney'],
    modelType: 'image',
  },
  {
    id: 'mj_style',
    label: 'MJ 风格',
    shortLabel: '风格',
    description: 'Midjourney 风格参数 (--style)',
    valueType: 'enum',
    options: [
      { value: 'default', label: '默认' },
      { value: 'raw', label: 'raw (Legacy)' },
    ],
    defaultValue: 'default',
    compatibleModels: [],
    compatibleTags: ['mj', 'midjourney'],
    modelType: 'image',
  },
  {
    id: 'mj_s',
    label: 'MJ 风格化',
    shortLabel: '风格化',
    description: 'Midjourney 风格化强度 (--s)',
    valueType: 'enum',
    options: [
      { value: 'default', label: '默认 (100)' },
      { value: '50', label: '50' },
      { value: '100', label: '100' },
      { value: '200', label: '200' },
      { value: '400', label: '400' },
      { value: '800', label: '800' },
      { value: '1000', label: '1000' },
    ],
    defaultValue: 'default',
    compatibleModels: [],
    compatibleTags: ['mj', 'midjourney'],
    modelType: 'image',
  },
  {
    id: 'mj_q',
    label: 'MJ 质量',
    shortLabel: '质量',
    description: 'Midjourney 质量档位 (--q)',
    valueType: 'enum',
    options: [
      { value: 'default', label: '默认 (1)' },
      { value: '1', label: '1x' },
      { value: '2', label: '2x' },
      { value: '4', label: '4x' },
    ],
    defaultValue: 'default',
    compatibleModels: [],
    compatibleTags: ['mj', 'midjourney'],
    modelType: 'image',
  },
  {
    id: 'mj_seed',
    label: 'MJ 种子',
    shortLabel: '种子',
    description: 'Midjourney 随机种子 (--seed)',
    valueType: 'enum',
    options: [
      { value: 'default', label: '默认 (随机)' },
      { value: '0', label: '0' },
      { value: '42', label: '42' },
      { value: '2024', label: '2024' },
      { value: '7777', label: '7777' },
      { value: '9999', label: '9999' },
    ],
    defaultValue: 'default',
    compatibleModels: [],
    compatibleTags: ['mj', 'midjourney'],
    modelType: 'image',
  },
];

const ALL_PARAMS = [
  ...VIDEO_PARAMS,
  ...IMAGE_PARAMS,
  ...AUDIO_PARAMS,
  {
    id: 'temperature',
    label: 'Temperature',
    shortLabel: '温度',
    description: '控制文本生成的发散程度',
    valueType: 'number',
    defaultValue: '0.7',
    min: 0,
    max: 2,
    step: 0.1,
    compatibleModels: [],
    modelType: 'text',
  },
  {
    id: 'top_p',
    label: 'Top P',
    shortLabel: '采样',
    description: '控制 nucleus sampling 范围',
    valueType: 'number',
    defaultValue: '1',
    min: 0,
    max: 1,
    step: 0.05,
    compatibleModels: [],
    modelType: 'text',
  },
  {
    id: 'max_tokens',
    label: 'Max Tokens',
    shortLabel: '长度',
    description: '限制文本输出长度',
    valueType: 'number',
    defaultValue: '4096',
    min: 1,
    max: 32768,
    step: 1,
    integer: true,
    compatibleModels: [],
    modelType: 'text',
  },
];
    // ── Compatibility (model-config.ts:3471-3551) ─────────────────────────
    /** OpenTu derives some param groups from its own model registry; Magpie's
     * registry is model-catalog.js, so resolve those ids from there instead. */
    function magpieCatalogIdsByVendor(vendor) {
        const catalog = window.MagpieModelCatalog;
        if (!catalog || !catalog.MODEL_CATALOG) return [];
        return Object.keys(catalog.MODEL_CATALOG).filter((id) =>
            catalog.MODEL_CATALOG[id].vendor === vendor);
    }

    // Already maintained in model-catalog.js (MODEL_CATALOG:224).
    const IMAGE_PARAMETER_MODEL_ALIASES = (window.MagpieModelCatalog &&
        window.MagpieModelCatalog.IMAGE_PARAMETER_MODEL_ALIASES) || {};

    function getModelConfig(modelId) {
        const catalog = window.MagpieModelCatalog;
        if (!catalog) return undefined;
        // The channel-style Seedream spellings (``seedream-v5.5``) are not
        // in the catalogue — they resolve through the family lookup, so the
        // parameter list is not empty and the 参数 button survives.
        if (typeof catalog.resolveModelConfig === 'function') {
            return catalog.resolveModelConfig(modelId);
        }
        return catalog.getStaticModelConfig(modelId);
    }

    function isGPTImage25ModelId(modelId) {
        return /^(?:gpt-?)?image-?2\.5(?:[-.]|$)/i.test(String(modelId || '').trim());
    }

    function isGPTImage2ModelId(modelId) {
        const id = String(modelId || '').trim();
        // GPT Image 2.6 是独立的渠道型号，不属于 GPT Image 2 家族
        // （OpenTu 的正则是 `(?:-|$)`，同样不会命中 "gpt-image-2.6-1k"
        //  也不会命中 "gpt-image-2.6"）。
        if (isGPTImage26ModelId(id)) return false;
        return /^(?:gpt-?)?image-?2(?:-|$)/i.test(id) &&
            !isGPTImage25ModelId(id);
    }

    function getCompatibleParams(modelId) {
        const modelConfig = getModelConfig(modelId);
        if (!modelConfig) return [];
        const normalizedModelId = modelConfig.id.toLowerCase();
        const parameterModelId =
            IMAGE_PARAMETER_MODEL_ALIASES[normalizedModelId] || normalizedModelId;

        // Tag set: explicit tags + type + vendor + id heuristics
        // (model-config.ts:3482-3502).
        const modelTags = new Set();
        (modelConfig.tags || []).forEach((t) => modelTags.add(String(t).toLowerCase()));
        if (modelConfig.type) modelTags.add(String(modelConfig.type).toLowerCase());
        if (modelConfig.vendor) modelTags.add(String(modelConfig.vendor).toLowerCase());
        const idLower = modelConfig.id.toLowerCase();
        if (idLower.includes('seedream')) modelTags.add('seedream');
        // Seedream 家族标签（4.x / 5.0 lite / 5.0 Pro / 5.5），
        // 供参数元数据按契约匹配，兼容各供应商不同的 ID 命名
        // （OpenTu ``constants/model-config.ts:4135-4137``）。
        const catalog = window.MagpieModelCatalog;
        if (catalog && typeof catalog.seedreamFamilyTags === 'function') {
            catalog.seedreamFamilyTags(modelConfig.id).forEach(
                (tag) => modelTags.add(String(tag).toLowerCase()));
        }
        if (idLower.startsWith('mj') || idLower.includes('midjourney')) modelTags.add('mj');
        if (idLower.includes('gemini')) modelTags.add('gemini');
        if (idLower.includes('gpt')) modelTags.add('gpt');
        if (idLower.includes('flux')) modelTags.add('flux');
        if (idLower.includes('veo')) modelTags.add('veo');
        if (idLower.includes('sora')) modelTags.add('sora');
        if (idLower.includes('seedance')) modelTags.add('seedance');
        if (idLower.includes('happyhorse')) modelTags.add('happyhorse');
        if (idLower.includes('suno') || idLower.includes('chirp')) {
            modelTags.add('suno');
            modelTags.add('audio');
            modelTags.add('music');
        }

        // Seedream 5.0 Flash has its own parameter set (OpenTu
        // ``constants/model-config.ts:3989-3993``): only the parameters that
        // were declared for the Flash model alone. The legacy Seedream ratio
        // table (``size`` with the eight ratio tokens) must not show up —
        // Flash only knows the native tiers.
        //
        // The check goes by the **family tag**: the channel spellings
        // (``seedream-v5-flash``) are the same model.
        if (modelTags.has(SEEDREAM_FLASH_FAMILY_TAG)) {
            return ALL_PARAMS.filter(
                (param) => (param.compatibleModels || []).length === 1 &&
                    String(param.compatibleModels[0]).toLowerCase() === SEEDREAM_FLASH_MODEL_ID);
        }

        const compatibleParams = ALL_PARAMS.filter((param) => {
            if (param.modelType !== modelConfig.type) return false;
            // The Flash parameters are declared for the Flash model alone —
            // they must never show up for another Seedream model
            // (OpenTu ``constants/model-config.ts:4156-4158``). The Flash
            // model itself is handled by the early return above.
            if ((param.compatibleModels || []).length === 1 &&
                String(param.compatibleModels[0]).toLowerCase() ===
                    SEEDREAM_FLASH_MODEL_ID) {
                return false;
            }
            const tagMatched = param.compatibleTags
                ? param.compatibleTags.some((tag) => modelTags.has(String(tag).toLowerCase()))
                : false;
            const idMatched =
                param.compatibleModels.some(
                    (compatibleModel) => String(compatibleModel).toLowerCase() === parameterModelId
                ) ||
                (param.compatibleModels.length === 0 && !(param.compatibleTags || []).length);
            if (param.id === 'background' &&
                (isGPTImage2ModelId(normalizedModelId) || isGPTImage25ModelId(normalizedModelId))) {
                const supportsTransparent = param.options
                    ? param.options.some((option) => option.value === 'transparent')
                    : false;
                return supportsTransparent === isGPTImage25ModelId(normalizedModelId);
            }
            if (idMatched || tagMatched) return true;
            // A model whose id carries the resolution tier
            // ("gemini-3-pro-image-preview-2k") is the same model as its
            // tier-less sibling, so it inherits that sibling's parameters
            // (OpenTu reaches the same tier through
            // ``inferGeminiImageQuality`` /
            // ``utils/gemini-image-size.ts:47-52``).
            return param.id === 'quality'
                && isGeminiTierSuffixedModelId(normalizedModelId)
                && param.compatibleModels.some((compatibleModel) => {
                    const base = geminiBaseModelId(String(compatibleModel).toLowerCase());
                    return base === geminiBaseModelId(normalizedModelId);
                });
        });

        // Seedream 5.5 exposes native resolution tiers instead of the
        // legacy ratio-to-pixel mapping used by the other Seedream models
        // (OpenTu ``constants/model-config.ts:4059-4073``). The legacy
        // ``size`` (the eight ratio tokens) and ``seedream_quality``
        // (2K / 3K / 4K) must not show up for 5.5 — they would fight with
        // the native tier.
        //
        // The check goes by the **family tag**, not by the exact id: the
        // channel spellings (``seedream-v5.5``) are the same model.
        if (modelTags.has(SEEDREAM_55_FAMILY_TAG)) {
            const nativeSize = compatibleParams.find(
                (param) => param.id === 'size' &&
                    (param.compatibleTags || []).some(
                        (tag) => String(tag).toLowerCase() === SEEDREAM_55_FAMILY_TAG));
            return compatibleParams.filter(
                (param) => param.id !== 'size' || param === nativeSize);
        }

        // Seedance 2.5 overrides (model-config.ts:3530-3550).
        if (!isSeedance25ModelId(modelId)) return compatibleParams;
        return compatibleParams.map((param) => {
            if (param.id === 'size') return Object.assign({}, param, { defaultValue: '480p' });
            if (param.id === 'duration') {
                return Object.assign({}, param, {
                    options: SEEDANCE_25_DURATION_OPTIONS, defaultValue: '4',
                });
            }
            if (param.id === 'ratio') {
                return Object.assign({}, param, {
                    options: SEEDANCE_25_RATIO_OPTIONS, defaultValue: '16:9',
                });
            }
            return param;
        });
    }

    function isSeedance25ModelId(modelId) {
        return String(modelId || '').toLowerCase() === SEEDANCE_25_MODEL_ID;
    }

    /**
     * Map a size onto one of the known GPT Image ratios.
     * OpenTu ``resolveKnownAspectRatio``
     * (image-size-quality-resolver.ts:177-202): a pixel size is reduced by
     * its greatest common divisor, so "2048x1024" becomes "2x1" — which is
     * not a known ratio and therefore falls back to 16:9 / 9:16 / 1x1.
     */
    function resolveKnownAspectRatio(size) {
        const normalized = String(size || '').trim().toLowerCase().replace(':', 'x');
        if (!normalized || normalized === 'auto') return null;
        if (KNOWN_GPT_IMAGE_RATIOS.indexOf(normalized) !== -1) return normalized;

        const match = /^(\d+)x(\d+)$/.exec(normalized);
        if (!match) return null;
        const width = Number(match[1]);
        const height = Number(match[2]);
        if (!width || !height) return null;
        const divisor = (a, b) => (b === 0 ? a : divisor(b, a % b));
        const ratioKey = (width / divisor(width, height)) + 'x' + (height / divisor(width, height));
        if (KNOWN_GPT_IMAGE_RATIOS.indexOf(ratioKey) !== -1) return ratioKey;
        if (width === height) return '1x1';
        return width > height ? '16x9' : '9x16';
    }

    /**
     * Normalise the parameters of the extended GPT Image 2.5 models.
     * OpenTu ``normalizeGPTImage25ResolutionParams``
     * (image-size-quality-resolver.ts:310-324): once a resolution tier is
     * selected, the size is a ratio again — a stale pixel size would
     * otherwise pin the output to the dimensions of the previous tier.
     */
    function normalizeGPTImage25ResolutionParams(modelId, params) {
        const normalizedModelId = String(modelId || '').trim().toLowerCase();
        if (GPT_IMAGE_25_EXTENDED_MODEL_IDS.indexOf(normalizedModelId) === -1) {
            return params;
        }
        const resolution = String((params && params.resolution) || '').trim().toLowerCase();
        if (['1k', '2k', '4k'].indexOf(resolution) === -1) return params;
        if (String((params && params.size) || '').trim().toLowerCase() === 'auto') {
            return params;
        }
        return Object.assign({}, params, {
            size: resolveKnownAspectRatio(params.size) || '1x1',
        });
    }

    function getParamsByModelType(modelType) {
        return ALL_PARAMS.filter((param) => param.modelType === modelType);
    }

    function getParamConfig(paramId) {
        return ALL_PARAMS.find((param) => param.id === paramId);
    }

    function getParamIds(modelType) {
        return (modelType ? getParamsByModelType(modelType) : ALL_PARAMS)
            .map((param) => param.id);
    }

    function getSizeOptionsForModel(modelId) {
        const sizeParam = getCompatibleParams(modelId).find((p) => p.id === 'size');
        return (sizeParam && sizeParam.options) || [];
    }

    function getDefaultSizeForModel(modelId) {
        const sizeParam = getCompatibleParams(modelId).find((p) => p.id === 'size');
        return (sizeParam && sizeParam.defaultValue) || 'auto';
    }

    window.MagpieModelConfig = {
        ALL_PARAMS: ALL_PARAMS,
        IMAGE_PARAMS: IMAGE_PARAMS,
        VIDEO_PARAMS: VIDEO_PARAMS,
        AUDIO_PARAMS: AUDIO_PARAMS,
        IMAGE_PARAMETER_MODEL_ALIASES: IMAGE_PARAMETER_MODEL_ALIASES,
        getCompatibleParams: getCompatibleParams,
        getParamsByModelType: getParamsByModelType,
        getParamConfig: getParamConfig,
        getParamIds: getParamIds,
        getSizeOptionsForModel: getSizeOptionsForModel,
        getDefaultSizeForModel: getDefaultSizeForModel,
        isGPTImage2ModelId: isGPTImage2ModelId,
        isGPTImage25ModelId: isGPTImage25ModelId,
        isGPTImage26ModelId: isGPTImage26ModelId,
        isGPTImage261KModelId: isGPTImage261KModelId,
        supportsGPTImage26Resolution: supportsGPTImage26Resolution,
        resolveKnownAspectRatio: resolveKnownAspectRatio,
        normalizeGPTImage25ResolutionParams: normalizeGPTImage25ResolutionParams,
    };
})(window);
