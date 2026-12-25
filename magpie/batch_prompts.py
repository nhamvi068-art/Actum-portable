"""用 LLM 把「一张主图 + 一组参考图」裂变成多组生图提示词。

裂变的质量全在 system prompt 上：
  * 必须**锁定主图外观**（生图最怕的就是产品被改形）；
  * 必须用「[图1]」这种标记引用主图 —— 只有带标记的提示词才能生成
    ``referenceBlock``，模型才真的知道「图1」是哪张；
  * 必须**描述参考图的版式**（分栏 / 横幅 / 步骤图…）；
  * 必须**只输出 JSON**，方便解析。
"""

from __future__ import annotations

import json
import re

try:
    from .chat import llm
except ImportError:      # pragma: no cover - loose-script execution
    import llm

try:
    from .chat.text_lint import count_english_words
except ImportError:      # pragma: no cover - loose-script execution
    from text_lint import count_english_words


# 生图提示词的英文单词数下限。
#
# 低于这个数的提示词几乎不可能生成可用图 —— 它只是把主图复述了一遍。
# 这条以前只写在 system prompt 里靠模型自觉，现在由服务端判定。
MIN_PROMPT_WORDS = 60


SYSTEM_PROMPT = """你是亚马逊电商视觉设计师。你要把「一张产品主图 + 若干张参考版面图」
裂变成多组可直接投喂生图模型的英文提示词。

硬性规则：
1. **产品一致性**：主图（[图1]）的产品外观、比例、材质、颜色、配件必须 100% 保持不变。
   提示词里必须显式写明「严格保持 [图1] 的外观结构与细节不变」。
2. **引用标记**：主图一律写作 [图1]，参考图写作 [图2]、[图3]……一一对应。
   每个标记后面必须紧跟主体名词，例如「[图1] 的剃须刀」，
   这样系统才能把「图1」翻译成模型看得懂的引用说明。
3. **版式复刻**：逐张描述该参考图的版式（分栏网格 / 信息图横幅 / 水花海报 / 步骤四宫格）、
   背景色调、排版文字（写出英文标题原文）。
4. **商业质感**：写明光线、布光、材质、分辨率、镜头。
5. **输出格式**：只输出一个 JSON 数组，不要任何解释文字、不要 Markdown 代码块。
   数组每个元素形如：
   {"refCode":"REF_01","layout":"多场景分栏","prompt":"完整提示词……"}
   prompt 字段是最终投喂模型的完整提示词，至少 60 个英文单词。

参考图清单：
{ref_list}

输出 JSON 数组。"""

_JSON_RE = re.compile(r"\[.*\]", re.S)
_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.S)


def build_ref_list(main_image, ref_images):
    """把主图与参考图列成给模型看的清单。"""
    lines = []
    if main_image:
        lines.append("[图1] = 基准主图：%s（%dx%d）" % (
            main_image.get("filename") or "主图",
            int(main_image.get("width") or 0),
            int(main_image.get("height") or 0)))
    for index, ref in enumerate(ref_images or []):
        number = index + 2
        lines.append("[图%d] = %s（%s）：%s" % (
            number, ref.get("code") or "REF", ref.get("category") or "",
            ref.get("label") or ""))
    return "\n".join(lines) or "（无参考图）"


def parse_plan(text):
    """解析 LLM 的输出。

    先试整体 JSON；模型有时会套一层 ```json 代码块，或者在数组前面
    说一句话 —— 所以再试「第一个 [...] 块」。都不行就返回空列表。
    """
    raw = str(text or "").strip()
    if not raw:
        return []
    raw = _FENCE_RE.sub("", raw).strip()

    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        data = None
    if isinstance(data, list):
        return [item for item in data if isinstance(item, dict)]

    match = _JSON_RE.search(raw)
    if match:
        try:
            data = json.loads(match.group(0))
        except (TypeError, ValueError):
            return []
        if isinstance(data, list):
            return [item for item in data if isinstance(item, dict)]
    return []


def plan_prompts(db, main_image=None, ref_images=None, requirement="",
                 count=4, model_value=None):
    """裂变出 ``count`` 组提示词。

    返回 ``[{refCode, layout, prompt}]``。失败时返回空列表 ——
    调用方负责让用户手动填。
    """
    refs = list(ref_images or [])
    # 上限 12 —— 画布上的选择器最多给到 12 组，再多用户也审不过来。
    target = max(1, min(int(count or 4), 12))

    user_text = (
        "请基于以上主图与参考图，裂变出 %d 组不同场景/版式的生图提示词。\n"
        "额外要求：%s\n"
        "每组提示词对应参考图清单里的一张参考图（按顺序覆盖），"
        "并给它一个对应的 refCode。" % (target, requirement or "无额外要求"))

    messages = [
        {"role": "system",
         # 用 replace 而不是 .format() —— 提示词里有一整段 JSON 示例，
         # 里面的花括号会被 .format() 当成占位符，直接炸掉。
         "content": SYSTEM_PROMPT.replace(
             "{ref_list}", build_ref_list(main_image, refs))},
        {"role": "user", "content": user_text},
    ]

    try:
        text, _trace, _model, _provider = llm.chat(
            db, messages, model_value or llm.preferred_text_model(db))
    except Exception:
        return []

    items = parse_plan(text)
    if not items:
        return []

    plans = []
    for index, item in enumerate(items[:target]):
        prompt = str(item.get("prompt") or "").strip()
        if not prompt:
            continue
        # 提示词里必须真的出现 [图1]，否则没有 referenceBlock，
        # 模型就不知道「主图」是哪张。
        if "[图1]" not in prompt and "[图 1]" not in prompt:
            prompt = "[图1] 的产品严格保持原样。%s" % prompt
        # 长度下限：喂给英文生图模型的提示词太短几乎不可能出可用图。
        # 这条以前只写在 system prompt 里（"至少 60 个英文单词"），靠
        # 模型自觉 —— 现在改成服务端判定。
        if count_english_words(prompt) < MIN_PROMPT_WORDS:
            continue
        ref_code = str(item.get("refCode") or "")
        if not ref_code and index < len(refs):
            ref_code = refs[index].get("code") or ""
        plans.append({
            "refCode": ref_code,
            "layout": str(item.get("layout") or ""),
            "prompt": prompt,
        })
    return plans
