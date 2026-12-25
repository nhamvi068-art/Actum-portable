#!/usr/bin/env python3
"""Seedream 家族标签推导（后端）。

前端有同一份实现（``magpie/static/seedream-model-family.js``），两者
必须保持一致 —— 前端决定「参数菜单里露出哪些参数」，后端决定「请求体
用哪套方言」。两边认的不是同一个模型时，用户会看到参数却拿不到对应的
图片。

移植自 OpenTu 1.2.16 ``constants/seedream-model-family.ts``。

不同供应商对同一代 Seedream 模型的 ID 命名并不一致：

- ``doubao-seedream-5-5-261028``（火山官方）
- ``doubao-seedream-5-0-lite-260128``（Tuzi 完整 Lite ID）
- ``seedream-5.0``（短写）
- ``seedream-v5.5``（版本号前缀写法）
- ``seedream-v5.5/layer-decomposition``（带子路径的渠道模型）

这里不维护一张会不断膨胀的模糊别名表，而是从模型 ID 推导**家族标签**。
标签只影响参数与方言的选择，不影响请求体里的 ``model`` 字段：请求始终
原样透传供应商 ID。
"""

import re


# Seedream 家族标签：由模型 ID 推导，供参数元数据与请求方言按契约匹配。
SEEDREAM_FAMILY_4 = "seedream-4"
SEEDREAM_FAMILY_5_LITE = "seedream-5-lite"
SEEDREAM_FAMILY_5_PRO = "seedream-5-pro"
SEEDREAM_FAMILY_5_FLASH = "seedream-5-flash"
SEEDREAM_FAMILY_5_5 = "seedream-5-5"

SEEDREAM_FAMILIES = (
    SEEDREAM_FAMILY_4,
    SEEDREAM_FAMILY_5_LITE,
    SEEDREAM_FAMILY_5_PRO,
    SEEDREAM_FAMILY_5_FLASH,
    SEEDREAM_FAMILY_5_5,
)


# 顺序敏感：更具体的模式必须排在更宽泛的模式之前。
# 各模式均使用前瞻，避免 ``seedream-5-0-pro`` 同时命中 lite 与 pro。
#
# Magpie 补了一条 ``seedream-5-flash``：OpenTu 的 Flash 只有官方 ID
# （``doubao-seedream-5-0-flash-260915``），但渠道也会用
# ``seedream-v5-flash`` 这种写法暴露同一个模型。
_SEEDREAM_FAMILY_PATTERNS = (
    (SEEDREAM_FAMILY_5_5, re.compile(r"seedream-5[-_.]5(?![0-9])")),
    # ``seedream-5.0-pro``（官方）与 ``seedream-5-pro``（渠道写法）。
    (SEEDREAM_FAMILY_5_PRO, re.compile(r"seedream-5(?:[-_.]0)?[-_.]pro")),
    # ``seedream-5.0-flash``（官方）与 ``seedream-5-flash``（渠道写法）。
    (SEEDREAM_FAMILY_5_FLASH, re.compile(r"seedream-5(?:[-_.]0)?[-_.]flash")),
    (SEEDREAM_FAMILY_5_LITE,
     re.compile(r"seedream-5[-_.]0(?![-_.]?(?:pro|flash))")),
    (SEEDREAM_FAMILY_4, re.compile(r"seedream-4(?![\d])")),
)


def normalize_seedream_model_id(model_id):
    """规范化模型 ID。

    - 去掉渠道子路径（``seedream-v5.5/layer-decomposition`` → ``seedream-v5.5``）；
    - 去掉 5.x 的版本号前缀（``seedream-v5.5`` → ``seedream-5.5``）。

    这样 ``seedream-v5.5`` 与 ``seedream-5.5`` 落到同一套家族规则上。

    注意：``seedream-v4`` 不做版本号归一化。它是内置模型，有自己独立的
    旧版参数契约，不能与 ``doubao-seedream-4-*`` 的画质档位混为一谈。
    """
    model_id = str(model_id or "").strip().lower()
    if not model_id:
        return ""

    # 渠道子路径：``seedream-v5.5/layer-decomposition`` 只按主模型判定家族。
    primary = model_id.split("/")[0]
    primary = re.sub(r"seedream[-_.]v(?=5[\d.]*)", "seedream-", primary)
    # 紧凑写法：``seedream5.5`` → ``seedream-5.5``。
    primary = re.sub(r"seedream(?=\d)", "seedream-", primary)
    # 紧凑版本号：``seedream-v55`` → ``seedream-5.5``。
    primary = re.sub(r"seedream-([0-9])([0-9])(?![0-9.])", r"seedream-\1.\2", primary)
    return primary


def derive_seedream_family_tags(model_id):
    """从模型 ID 推导 Seedream 家族标签。

    - 非 Seedream 模型返回空元组；
    - 未知近似 ID（例如 ``seedream-v4``）不会被强行归类；
    - 只做「这一族是不是 Seedream」的判断，具体参数契约仍由参数元数据负责。
    """
    normalized = normalize_seedream_model_id(model_id)
    if "seedream" not in normalized:
        return ()

    return tuple(
        family for family, pattern in _SEEDREAM_FAMILY_PATTERNS
        if pattern.search(normalized)
    )


def is_seedream_family(model_id, family):
    """该模型 ID 是否命中指定 Seedream 家族。"""
    return family in derive_seedream_family_tags(model_id)


__all__ = [
    "SEEDREAM_FAMILIES",
    "SEEDREAM_FAMILY_4",
    "SEEDREAM_FAMILY_5_LITE",
    "SEEDREAM_FAMILY_5_PRO",
    "SEEDREAM_FAMILY_5_FLASH",
    "SEEDREAM_FAMILY_5_5",
    "derive_seedream_family_tags",
    "is_seedream_family",
    "normalize_seedream_model_id",
]
