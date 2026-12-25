/* ═══════════════════════════════════════════════════════════════════
   Magpie — Seedream 家族标签推导
   移植自 OpenTu 1.2.16 ``constants/seedream-model-family.ts``。

   不同供应商对同一代 Seedream 模型的 ID 命名并不一致：

   - ``doubao-seedream-5-5-261028``（火山官方）
   - ``doubao-seedream-5-0-lite-260128``（Tuzi 完整 Lite ID）
   - ``seedream-5.0``（短写）
   - ``seedream-v5.5``（版本号前缀写法）
   - ``seedream-v5.5/layer-decomposition``（带子路径的渠道模型）

   这里不维护一张会不断膨胀的模糊别名表，而是从模型 ID 推导**家族标签**，
   让参数元数据可以用「精确 ID + 家族标签」双通道匹配。

   标签只影响参数元数据，不影响请求体里的 ``model`` 字段：请求始终原样
   透传供应商 ID。

   为什么必须有这个模块：Magpie 的型号目录（``model-catalog.js``）只收录
   官方 ID。渠道用 ``seedream-v5.5`` 这种写法时，目录查不到 → 参数列表为空
   → 参数按钮直接消失。家族标签把这类写法接回同一套参数契约。
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    /** Seedream 家族标签：由模型 ID 推导，供参数元数据按契约匹配。 */
    const SEEDREAM_FAMILIES = [
        'seedream-4',
        'seedream-5-lite',
        'seedream-5-pro',
        'seedream-5-flash',
        'seedream-5-5',
    ];

    /**
     * 规范化模型 ID：
     * - 去掉渠道子路径（``seedream-v5.5/layer-decomposition`` → ``seedream-v5.5``）；
     * - 去掉 5.x 的版本号前缀（``seedream-v5.5`` → ``seedream-5.5``）。
     *
     * 这样 ``seedream-v5.5`` 与 ``seedream-5.5`` 落到同一套家族规则上。
     *
     * 注意：``seedream-v4`` 不做版本号归一化。它是内置模型，有自己独立的
     * 旧版参数契约，不能与 ``doubao-seedream-4-*`` 的画质档位混为一谈。
     */
    function normalizeSeedreamModelId(modelId) {
        const id = String(modelId || '').trim().toLowerCase();
        if (!id) return '';

        // 渠道子路径：``seedream-v5.5/layer-decomposition`` 只按主模型判定家族。
        const primary = id.split('/')[0];
        return primary
            // 5.x 版本号前缀：``seedream-v5.5`` → ``seedream-5.5``。
            .replace(/seedream[-_.]v(?=5[\d.]*)/, 'seedream-')
            // 紧凑写法：``seedream5.5`` → ``seedream-5.5``。
            .replace(/seedream(?=\d)/, 'seedream-')
            // 紧凑版本号：``seedream-v55`` → ``seedream-5.5``。
            .replace(/seedream-([0-9])([0-9])(?![0-9.])/, 'seedream-$1.$2');
    }

    /**
     * 顺序敏感：更具体的模式必须排在更宽泛的模式之前。
     * 各模式均使用前瞻，避免 ``seedream-5-0-pro`` 同时命中 lite 与 pro。
     *
     * Magpie 补了一条 ``seedream-5-flash``：OpenTu 的 Flash 只有官方 ID
     * （``doubao-seedream-5-0-flash-260915``），但渠道也会用
     * ``seedream-v5-flash`` 这种写法暴露同一个模型。
     */
    const SEEDREAM_FAMILY_PATTERNS = [
        { family: 'seedream-5-5', pattern: /seedream-5[-_.]5(?![0-9])/ },
        // ``seedream-5.0-pro``（官方）与 ``seedream-5-pro``（渠道写法）。
        { family: 'seedream-5-pro', pattern: /seedream-5(?:[-_.]0)?[-_.]pro/ },
        // ``seedream-5.0-flash``（官方）与 ``seedream-5-flash``（渠道写法）。
        { family: 'seedream-5-flash', pattern: /seedream-5(?:[-_.]0)?[-_.]flash/ },
        {
            family: 'seedream-5-lite',
            pattern: /seedream-5[-_.]0(?![-_.]?(?:pro|flash))/,
        },
        { family: 'seedream-4', pattern: /seedream-4(?![\d])/ },
    ];

    /**
     * 从模型 ID 推导 Seedream 家族标签。
     *
     * - 非 Seedream 模型返回空数组；
     * - 未知近似 ID（例如 ``seedream-v4``）不会被强行归类；
     * - 只做「这一族是不是 Seedream」的判断，具体参数契约仍由参数元数据负责。
     */
    function deriveSeedreamFamilyTags(modelId) {
        const id = normalizeSeedreamModelId(modelId);
        if (!id.includes('seedream')) {
            return [];
        }

        return SEEDREAM_FAMILY_PATTERNS
            .filter((entry) => entry.pattern.test(id))
            .map((entry) => entry.family);
    }

    /** 该模型 ID 是否命中指定 Seedream 家族。 */
    function isSeedreamFamily(modelId, family) {
        return deriveSeedreamFamilyTags(modelId).indexOf(family) !== -1;
    }

    window.MagpieSeedreamFamily = {
        SEEDREAM_FAMILIES: SEEDREAM_FAMILIES,
        normalizeSeedreamModelId: normalizeSeedreamModelId,
        deriveSeedreamFamilyTags: deriveSeedreamFamilyTags,
        isSeedreamFamily: isSeedreamFamily,
    };
})();
