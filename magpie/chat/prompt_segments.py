"""系统提示的**分段注册表**。

为什么要有这个模块
------------------
``bench/INVENTORY.md`` §A.1 把 ``DEFAULT_SYSTEM_PROMPT`` 拆成了十段，
但那份拆解是**散文** —— 审阅者没法据此复现实验，因为「第 4 段」到底
是哪些字节，取决于当时那段文字长什么样。

这里把拆解**固化成代码**：每一段有稳定的 id、稳定的首行锚点、以及
它归属的条件（A / B / C）。消融实验的条件 B / C 就是按 id 从这张表里
挑段拼出来的 —— 不再是「某人当时手改了提示词」。

三段式分类口径与 INVENTORY 一致：

* ``identity``   —— 角色声明。不可约判定：模型得知道它是谁。
* ``mechanical`` —— 服务端已经强制，提示词里再说一遍是冗余。
* ``domain``     —— 领域判断，工具 schema 表达不了，**必须留在提示词里**。

段的文本从 ``DEFAULT_SYSTEM_PROMPT`` 里**切出来**，不另存一份 —— 这样
提示词改了，段的内容跟着变，不会出现「注册表和提示词各说各话」。

条件定义（与 ``bench/PREREGISTRATION.md`` 一致）：

* **A**：全量 —— 现状的所有段。
* **B**：仅域专用指令 —— 保留 ``domain`` 段，删掉 ``mechanical`` 段。
* **C**：最小根指令 —— 只保留角色 + 工具清单 + 身份锚点。

「附图直看」这一段（``mechanical``）在服务端已经被
``tools._search_targets_attached_image`` 与
``agent.describe_attached_images`` 双重强制 —— 但 INVENTORY §A.1 说它
「待消融判定」，所以这里**保留在注册表里并标注为 mechanical**，由实验
结果决定它是否真的可删。
"""

from __future__ import annotations


# 段 id → (锚点首行, 分类)
#
# 锚点用「段的第一行」定位，而不是行号或字节偏移 —— 提示词里改一段
# 散文时，行号会漂，字节偏移会漂，首行相对稳定。锚点对不上时构建会
# 直接报错，不静默跳过 —— 静默跳过意味着「实验跑的条件跟以为的不一样」。
SEGMENTS = {
    "identity": {
        "anchor": "你是 Magpie 的图库助手。",
        "kind": "identity",
        "title": "角色声明",
        "note": "模型得知道它是谁、在管什么。",
    },
    "capabilities": {
        "anchor": "Magpie 是一个本地图片库管理器。",
        "kind": "identity",
        "title": "能力概览",
        "note": "检索 / 分析 / 修改 —— 工具清单已经说了大半，但「能改图库」"
                "这一层含义只有这句散文说得清。",
    },
    "tool_list": {
        "anchor": "可用工具：",
        "kind": "identity",
        "title": "工具清单占位符",
        "note": "{tools} 由 describe_tools_grouped() 注入 —— 占位符必须留着。",
    },
    "attached_image_direct": {
        "anchor": "最重要的一条：用户消息里附着的图",
        "kind": "mechanical",
        "title": "附图直看",
        "note": "服务端已强制（tools._search_targets_attached_image 拦检索，"
                "agent.describe_attached_images 告知已附图）。"
                "INVENTORY §A.1 标注为「候选删除，待消融判定」。",
    },
    "answer_rules": {
        "anchor": "回答规则：",
        "kind": "mixed",
        "title": "回答规则",
        "note": "混合：附图/无附图分支已被服务端强制；"
                "「带 id」「中文简洁」是表达约定 —— 不可约但很短。",
    },
    "write_prompt": {
        "anchor": "写提示词时：",
        "kind": "domain",
        "title": "fill_composer 语义",
        "note": "「调用后不自动发送」不在工具 schema 里 —— 不可约判定。",
    },
    "prompt_card": {
        "anchor": "存成提示词卡片时",
        "kind": "domain",
        "title": "prompt/skill 二分 + 图序规则",
        "note": "两套工具都能「存下来反复用」，工具名表达不出区别 ——"
                "不可约判定。",
    },
    "modify_library": {
        "anchor": "修改图库时：",
        "kind": "domain",
        "title": "破坏性操作需确认",
        "note": "不可约判定。",
    },
    "blur_vs_regen": {
        "anchor": "处理像素时：",
        "kind": "domain",
        "title": "image_blur vs 重画",
        "note": "工具描述说不了「重画出来的图已经不是同一张了」 —— "
                "不可约判定。",
    },
    "batch_workflow": {
        "anchor": "做批量生图时",
        "kind": "domain",
        "title": "批量生图两步工作流",
        "note": "extract_amazon_images → plan_batch_prompts 的顺序 —— "
                "不可约判定（工作流顺序）。",
    },
}


# 顺序 = 在提示词里的出现顺序。段落之间用空行分隔。
SEGMENT_ORDER = [
    "identity",
    "capabilities",
    "tool_list",
    "attached_image_direct",
    "answer_rules",
    "write_prompt",
    "prompt_card",
    "modify_library",
    "blur_vs_regen",
    "batch_workflow",
]


# 条件 → 保留的段 id 集合
#
# **A** 全量。
# **B** 仅域专用指令：域判定的段留下，mechanical 的删掉，identity 留下
#     （角色是「根指令」，不是「域专用指令」）。
# **C** 最小根指令：只剩角色 / 能力概览 / 工具清单。
CONDITIONS = {
    "A": {
        "title": "全量",
        "segments": list(SEGMENT_ORDER),
    },
    "B": {
        "title": "仅域专用指令",
        "segments": [
            "identity",
            "capabilities",
            "tool_list",
            "write_prompt",
            "prompt_card",
            "modify_library",
            "blur_vs_regen",
            "batch_workflow",
        ],
    },
    "C": {
        "title": "最小根指令",
        "segments": ["identity", "capabilities", "tool_list"],
    },
}


def segment_text(prompt, segment_id):
    """从整段提示词里切出某个注册段的原文。

    按锚点首行定位 —— 段落以空行分隔，所以一段就是「从锚点行开始到
    下一个空行为止」。锚点找不到时抛 ``KeyError``，不静默返回空串。
    """
    spec = SEGMENTS[segment_id]
    anchor = spec["anchor"]
    for block in prompt.split("\n\n"):
        if block.split("\n", 1)[0].startswith(anchor):
            return block
    raise KeyError(
        "在系统提示里找不到段 %s 的锚点 %r —— 提示词改过了，"
        "注册表要跟着更新" % (segment_id, anchor))


def segment_map(prompt, strict=True):
    """把整段提示词拆成 ``{segment_id: 原文}``。

    会校验：每一段都能被锚点定位，且拼回去与原文**逐字节相等**。
    拼不回去说明注册表和提示词脱节了 —— 这时必须失败，而不是产出
    一个「差不多」的实验条件。

    ``strict=False`` 时，**定位不到**的段只是不出现在结果里，而不是
    抛异常。守卫测试要用它 —— 剪掉一段之后，守卫应该说「这段没了」，
    而不是抛一个 ``KeyError`` 让读者去猜是哪段出了问题。
    """
    result = {}
    for segment_id in SEGMENT_ORDER:
        try:
            result[segment_id] = segment_text(prompt, segment_id)
        except KeyError:
            if strict:
                raise

    if not result:
        return result

    rebuilt = "\n\n".join(result[sid] for sid in SEGMENT_ORDER
                          if sid in result)
    if strict and rebuilt != prompt:
        raise ValueError(
            "按注册表拼回去与原提示词不一致 —— 注册表和 DEFAULT_SYSTEM_PROMPT "
            "脱节了（差 %d 字节）" % abs(
                len(rebuilt.encode("utf-8")) - len(prompt.encode("utf-8"))))
    return result


def build_prompt(prompt, condition, tools_block):
    """按条件拼出该次实验用的系统提示。

    ``tools_block`` 是 ``tools.describe_tools_grouped()`` 的产物 —— 工具
    清单在三个条件下都一样（INVENTORY §F：「工具清单已由代码生成」，
    它本身就是机器可读清单，删了模型就不知道有哪些工具）。

    **只对工具清单那一段做 ``.format``** —— 提示词正文里有
    ``{{"id": 12}}`` 这种带花括号的示例，整段 ``.format`` 会把它们
    变成 ``{"id": 12}``，条件 A 就不再等于基线了。所以这里对每一段
    分别处理：工具清单那段填 ``{tools}``，其余段**原样**拼接。
    """
    if condition not in CONDITIONS:
        raise KeyError("未知条件：%s（已知：%s）"
                       % (condition, ", ".join(sorted(CONDITIONS))))
    segments = segment_map(prompt, strict=False)
    blocks = []
    for segment_id in CONDITIONS[condition]["segments"]:
        text = segments.get(segment_id)
        if text is None:
            raise KeyError(
                "条件 %s 需要段 %s，但提示词里找不到它 —— 提示词改过了，"
                "注册表要跟着更新" % (condition, segment_id))
        if segment_id == "tool_list":
            # 这一段的模板是 ``可用工具：\\n{tools}``。
            text = text.format(tools=tools_block)
        blocks.append(text)
    return "\n\n".join(blocks)


def condition_bytes(prompt, conditions=None):
    """每个条件下的提示字节数（不含注入的工具清单本身）。"""
    conditions = conditions or sorted(CONDITIONS)
    return {
        condition: len(build_prompt(prompt, condition, "").encode("utf-8"))
        for condition in conditions
    }
