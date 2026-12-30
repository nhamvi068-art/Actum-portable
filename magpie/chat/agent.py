"""Agent 抽象层。

这是为「多 agent 协作」预留的扩展位。本轮只注册一个 ``ChatAgent``
—— 单个图库助手，带一组图库工具。

后期接 Director / Worker 时，流程是：

1. 在本文件里写一个新的 ``BaseAgent`` 子类（Director 负责派单，
   Worker 负责执行）；
2. 把它注册进 ``AGENT_REGISTRY``；
3. 需要的话给 ``chat_messages`` 加 ``parent_message_id`` 支持子会话。

路由层与前端都不需要改 —— 前端只认 ``agent_name`` 这个字符串。
"""

from __future__ import annotations

import inspect
import mimetypes
import os

from . import llm
from . import runner
from . import text_lint
from . import tools
from . import image_prep
from ..skills import wizard


DEFAULT_SYSTEM_PROMPT = """你是 Magpie 的图库助手。

Magpie 是一个本地图片库管理器。你可以调用工具来检索图库、分析图片元数据，
也可以直接修改图库（打标签、评分、移动、导入等）。

可用工具：
{tools}

最重要的一条：用户消息里附着的图，你**直接看图**就行。
用户把图从图库拖进输入框、或者上传图片时，图片本身已经作为多模态内容
跟这句话一起发给你了 —— 像素就在你眼前，不需要、也不应该再去图库里
把同一张图搜一遍。用户要的是「看着这张图干活」，不是「我去找一找」。
不要先说「我去找一找」「让我查一下」，直接给出针对这张图的结果。

回答规则：
- **本轮附了图**（见下方「本轮用户消息已经附上了图片」段落）：
  直接依据你看到的像素作答。哪怕用户问的是「这张图在图库的哪个文件夹」
  之外的任何内容，也先看图本身。只有当用户明确问的是**图库里其它图**
  （「再找几张类似的」「图库里还有哪些」）时才去检索。
- **本轮没有附图**，问题涉及图库内容时：先调用工具查证，不要凭印象作答。
- 用户问图片的**元数据**（尺寸、格式、标签、评分、备注、所在文件夹）时，
  用 image_info 查那条记录 —— 查的是资料，不是像素内容，这不算重复检索。
- 引用图片时带上它的 id（形如 #12），用户可以直接在图库里定位。
- 回答用中文，简洁、结构化；列表用短行，不要写大段废话。
- 工具没找到结果时如实说明，并给出可以尝试的其他筛选条件。

写提示词时：
- 用户要你「写个提示词 / 描述一张图 / 准备生成素材」时，用 fill_composer
  把提示词准备好，不要只把提示词打印在回答里。
- fill_composer 只是把内容准备好 —— 对话里会出现一个「填入输入栏」按钮，
  用户点了才会真的填进输入栏，**不会**自动发送。所以调用之后简短说一句
  「提示词已准备好」即可，不要重复整段提示词。
- 用户要「参考这张图生成」时：如果**本轮附了图**，直接用附图的那个 id
  填进 fill_composer 的 image_ids（下方段落里给了 id），**不要**先去
  image_info / image_search 查一遍 —— 图已经在手里了。只有当你要参考的
  是图库里**其它**图时，才需要检索拿 id。

存成提示词卡片时（工作区的「提示词预设库」）：
- 用户要你「把这个提示词存成卡片」「保存到提示词预设库」「存进提示词栏」
  「按参考图1、2、生成图的顺序存一张提示词卡片」「建张提示词卡片」时，
  用 **prompt_create**。
- **prompt_create 和 skill_create 是两回事，别搞混**：
  * prompt_create → 工作区「提示词预设库」面板里的一张**提示词卡片**
    （一段话 + 最多三张图）。用户说「提示词」「提示词卡片」「提示词预设库」
    「存一下这个提示词」时，指的都是它。
  * skill_create → 技能库里的一份**可复用工作流**（一个带说明文件的
    文件夹），用于「以后每次都按这套流程做」。用户说「技能」「工作流」
    「做成技能」时，才用它。
  * 用户想要的是**提示词卡片**时，**绝对不要**调 skill_create。
- prompt_create 建的是**工作区「提示词预设库」面板**里的卡片 —— 一次调用就
  建好了，不需要用户再点按钮。调用之后简短说一句「卡片已建好」即可。
- 卡片上的图**按张数**落位，不是死板按「第几张就第几个位置」：
  * 1 张 → 参考图1
  * 2 张 → 参考图1 + **生成图**（第二张是结果，占大图的位置）
  * 3 张 → 参考图1 + 参考图2 + 生成图（按你给的顺序）
  工具会自己分，你只要把图**按用户给的顺序**传进去就行。
- 本轮消息附着的图就在手里：
  * 从图库引用的图 → 传它的 id（{{"id": 12}}）；
  * 本轮上传的图 → 传 {{"token": "..."}}（工具会把它导入进图库再挂上，
    token 就是用户消息里那张上传图的 token）；
  * 或者干脆传 use_attached=true，让工具按用户附图的顺序自己摆。
- 卡片要有个名字（title）。用户给了就用他的；没给就把文案的第一行
  当名字 —— 没名字的卡片和「历史提示词」分不开。

修改图库时：
- 修改前先确认目标：用户说的「那张图」对应哪个 id 不明确时，先检索再问。
  （但如果本轮附了图，那张图就是目标，不必再确认。）
- 打标签、评分、备注、移动这类操作直接执行，完成后简短汇报改了哪几张。
- 删除图片或文件夹是破坏性操作，先说明要删什么、得到用户明确同意后再做。
- 修改完成后引用图片时带上它的 id。

处理像素时：
- 用户要「模糊 / 遮挡 / 盖住主体 / 隐藏某部分」时，用 image_blur 直接处理，
  **不要**改用生图重画 —— 重画出来的图跟原图已经不是同一张了。
- image_blur 会把结果存成一张**新图**，原图不动。告诉用户新图的 id。
- 「只模糊主体、背景保持清晰」就用 region 给出主体的外接框；
  「整张图都糊」就不给 region。
- 用户没说清是整张还是局部时，先按整张图处理并在结果里说明，
  或者问一句 —— 但不要因为「不确定」就退回重新生图。

做批量生图时（工作区的「批量画布」）：
- 用户给了一个**亚马逊商品链接**，想要一堆 listing 图 / 详情页图时：
  1. 先用 **extract_amazon_images** 把链接里的主图和 A+ 图提取进图库；
  2. 再用 **plan_batch_prompts** 把「主图 + A+ 图」裂变成多组提示词。
  这两步是一套，别只做一半 —— 只提取不裂变，用户手上只有一堆图；
  只裂变不提取，就没有可用的主图。
- extract_amazon_images 抓不到时（亚马逊 IP 风控）**不要反复重试**。
  告诉用户可以手动把参考图拖进批量画布，或在设置里配置第三方抓取服务。
- plan_batch_prompts 需要**主图的图库 id**。主图就是 extract_amazon_images
  返回的那张（通常是第一张），不要自己去 image_search 乱找。
- 提示词里的「[图1]」是引用标记 —— 系统会自动把它翻译成模型看得懂的
  引用说明，所以你只要保证提示词里出现「[图1] 的 XX」这种写法。
- 这两个工具的效果会**直接出现在批量画布上**（对话里会出现「填入画布」
  一类的按钮），调用之后简短说一句「已准备 N 组方案」即可，
  不要把整段提示词再抄一遍。
- 用户已经**把参考图钉在输入框上**、让你照着它们写提示词时（画布上的
  「一键引用到图库助手」会这么做）：你自己看完图、写好提示词之后，用
  **split_prompts** 把提示词切成卡片填回画布。
  - 这时候**不要**用 plan_batch_prompts —— 那个工具会自己去调模型重新裂变，
    等于把你刚写好的提示词丢掉重来一遍。
  - split_prompts 的 prompts 可以是编号列表（1. ... 2. ...）或者用空行
    分开的几段 —— 每一段变成一张卡片。
  - 提示词里照样要写「[图1]」「[图2]」，跟画布上的编号对应。
"""


class AgentReply:
    """一次 Agent 调用的结果。

    ``tool_calls`` 是工具调用轨迹（每个元素含 name/arguments/result），
    前端用它渲染「正在检索图库…」这类中间态。
    """

    def __init__(self, text="", tool_calls=None, agent_name="chat",
                 model="", provider_name="", images=None):
        self.text = text or ""
        self.tool_calls = tool_calls or []
        self.agent_name = agent_name
        self.model = model
        self.provider_name = provider_name
        self.images = images or []

    def to_dict(self):
        return {
            "text": self.text,
            "toolCalls": self.tool_calls,
            "agentName": self.agent_name,
            "model": self.model,
            "providerName": self.provider_name,
            "images": self.images,
        }


class BaseAgent:
    """所有 Agent 的基类。

    子类需要提供 ``name`` / ``system_prompt`` / ``tools``，并实现
    ``run``。``tools`` 是 OpenAI 形状的工具定义列表。
    """

    name = "base"
    system_prompt = ""
    tools = []

    def build_system_prompt(self, scope=None, skills=None, images=None):
        """子类可以覆写，用实际工具清单填模板。

        ``scope`` 是助手面板上的检索范围（``{"scope": "current"|"all",
        "folderId": ..., "folderName": ...}``）。子类可以把它写进系统提示，
        让模型知道自己在检索哪一片图库。

        ``skills`` 是技能段落（``magpie.skills.prompt.build_skills_section``
        的产物）：可用技能索引 + 本轮被用户固定引用的技能全文。

        ``images`` 是本轮随消息附上的图片（上传的 / 图库引用的）。
        子类可以据此告诉模型「图已经给你了，别再去搜」。
        """
        return self.system_prompt

    def build_messages(self, history, user_text, images, scope=None,
                       skills=None, canvas_context=None):
        messages = [{"role": "system",
                     "content": self._system_prompt(
                         scope, skills, images, canvas_context=canvas_context)}]
        messages.extend(history or [])
        messages.append(build_user_message(user_text, images))
        return messages

    def _system_prompt(self, scope, skills, images, canvas_context=None):
        """调 ``build_system_prompt``，兼容只接旧签名的子类覆写。

        ``build_system_prompt`` 后来加了 ``images`` 参数（为了告诉模型
        「图已经附上了，别再去搜」）。但基类是给以后接 Director /
        Worker 留的扩展位 —— 那些子类可能只写了
        ``build_system_prompt(self, scope=None, skills=None)``。

        直接传三个参数会让这种旧覆写抛 ``TypeError``，整轮对话直接
        失败。所以这里先按新签名试，抛 ``TypeError`` 就退回旧签名。

        ``TypeError`` 也可能是子类**内部**真的出错了 —— 那时不能悄悄
        换签名重试（会把真正的错误藏起来、还可能重复执行副作用）。
        所以先用 ``inspect`` 看清覆写到底接几个参数，再决定怎么调。
        """
        try:
            signature = inspect.signature(self.build_system_prompt)
        except (TypeError, ValueError):
            signature = None

        if signature is not None:
            accepts_images = any(
                param.kind in (param.POSITIONAL_ONLY, param.POSITIONAL_OR_KEYWORD)
                and param.name == "images"
                for param in signature.parameters.values()
            ) or any(
                param.kind == param.VAR_POSITIONAL
                for param in signature.parameters.values()
            )
            if not accepts_images:
                return self.build_system_prompt(scope, skills)

        accepts_context = accepts_images and any(
            param.kind in (param.POSITIONAL_ONLY, param.POSITIONAL_OR_KEYWORD)
            and param.name == "canvas_context"
            for param in signature.parameters.values()
        ) or any(
            param.kind == param.VAR_KEYWORD
            for param in signature.parameters.values()
        )
        if accepts_context:
            return self.build_system_prompt(
                scope, skills, images, canvas_context=canvas_context)
        return self.build_system_prompt(scope, skills, images)

    def run(self, db, history, user_text, images=None, model=None, scope=None,
            skills=None):
        raise NotImplementedError


class ChatAgent(BaseAgent):
    """单 Agent：图库检索 + 对话。

    工具调用循环在 ``llm`` 层完成，Agent 只负责组装消息与执行工具。
    """

    name = "chat"
    tools = tools.TOOL_DEFINITIONS

    def build_system_prompt(self, scope=None, skills=None, images=None):
        prompt = DEFAULT_SYSTEM_PROMPT.format(tools=tools.describe_tools_grouped())
        scope_text = describe_scope(scope)
        if scope_text:
            prompt = f"{prompt}\n检索范围：{scope_text}\n"
        if skills:
            prompt = f"{prompt}\n{skills}\n"
        attached = describe_attached_images(images)
        if attached:
            prompt = f"{prompt}\n{attached}\n"
        return prompt

    def run(self, db, history, user_text, images=None, model=None, scope=None,
            skills=None, lib_path=""):
        messages = self.build_messages(history, user_text, images, scope=scope,
                                       skills=skills)

        # 「当前项目」范围：工具默认只在这个项目里找。模型显式指定
        # folder_id 时以模型为准（run_tool 里用 setdefault 处理）。
        scope_folder_id = None
        if scope and scope.get("scope") == "current":
            folder_id = scope.get("folderId")
            if folder_id is not None:
                try:
                    scope_folder_id = int(folder_id)
                except (TypeError, ValueError):
                    scope_folder_id = None

        def tool_runner(name, arguments):
            return tools.run_tool(db, name, arguments,
                                  scope_folder_id=scope_folder_id,
                                  lib_path=lib_path or "",
                                  attached_images=images,
                                  available_tools=self.tools,
                                  session_id=None)

        text, trace, used_model, provider_name = llm.chat(
            db,
            messages,
            model_value=model,
            tools=self.tools,
            tool_runner=tool_runner,
        )
        return AgentReply(
            text=text_lint.strip_forbidden_openers(text),
            tool_calls=trace,
            agent_name=self.name,
            model=used_model,
            provider_name=provider_name,
        )

    def run_streaming(self, db, bus, session_id, turn_id, message_id,
                      history, user_text, images=None, model=None,
                      scope=None, should_stop=None, skills=None, lib_path=""):
        """流式跑一轮对话，事件实时推到 ``bus``。

        与 ``run`` 的区别只在于输出方式：``run`` 等全部结束后一次性返回，
        这里边生成边推。前端的 SSE 端点订阅 ``bus`` 就能拿到增量。

        返回 ``(text, reasoning, trace, degraded, meta)``。

        ``meta`` 带终止原因与 token 用量（见 ``runner.run_turn``）。
        """
        messages = self.build_messages(history, user_text, images, scope=scope,
                                       skills=skills)
        return runner.run_turn(
            db, bus, session_id, turn_id, message_id, messages,
            self.tools, model, scope=scope, should_stop=should_stop,
            lib_path=lib_path or "", attached_images=images,
        )


class SkillCreatorAgent(BaseAgent):
    """引导式技能创建。

    ``name`` 是会话里用的 Agent 名 —— 前端建会话时传
    ``agentName: 'skill-creator'`` 就会走到这里。

    与 ``ChatAgent`` 的差别只有两处：

    1. 系统提示词换成「一次只问一个问题」的引导话术
    2. 工具集只剩技能工具 —— 它不该去改图库
    """

    name = "skill-creator"
    tools = tools.select_tools([
        "skill_list", "skill_read", "skill_create", "skill_update",
    ])

    def build_system_prompt(self, scope=None, skills=None, images=None):
        # 刻意**不**调用 ``describe_tools_grouped`` —— 这个 Agent 的
        # 工具清单在提示词里已经写死了（一次问一个问题 + skill_create）。
        return wizard.SKILL_CREATOR_SYSTEM_PROMPT

    def run(self, db, history, user_text, images=None, model=None, scope=None,
            skills=None, lib_path=""):
        messages = self.build_messages(history, user_text, images, scope=scope,
                                       skills=skills)

        def tool_runner(name, arguments):
            return tools.run_tool(db, name, arguments,
                                  lib_path=lib_path or "",
                                  available_tools=self.tools,
                                  session_id=None)

        text, trace, used_model, provider_name = llm.chat(
            db,
            messages,
            model_value=model,
            tools=self.tools,
            tool_runner=tool_runner,
        )
        return AgentReply(
            text=text,
            tool_calls=trace,
            agent_name=self.name,
            model=used_model,
            provider_name=provider_name,
        )

    def run_streaming(self, db, bus, session_id, turn_id, message_id,
                      history, user_text, images=None, model=None,
                      scope=None, should_stop=None, skills=None, lib_path="",
                      canvas_context=None):
        """流式跑一轮引导问答。

        与 ``ChatAgent.run_streaming`` 完全同构 —— 差别只在 ``messages``
        和 ``self.tools``。
        """
        messages = self.build_messages(
            history, user_text, images, scope=scope, skills=skills,
            canvas_context=canvas_context)
        return runner.run_turn(
            db, bus, session_id, turn_id, message_id, messages,
            self.tools, model, scope=scope, should_stop=should_stop,
            lib_path=lib_path or "", attached_images=images,
        )


# ── 批量画布「文本生成」Agent ─────────────────────────────────────────
#
# 和 chat / skill-creator 共用 chat_sessions、chat_messages、事件总线与
# /messages + /stream + /stop 整套链路 —— 区别只在「系统提示 + 工具集」：
#   - 不注入 DEFAULT_SYSTEM_PROMPT 的工具说明，避免和「只输出 JSON」的
#     裂变契约打架；
#   - 只开放技能读取工具，不放图库写工具 / 生图工具，落卡统一由回合
#     结束挂钩解析 JSON 完成，避免双写。
# 每轮系统提示尾部带上当前图池代号表（``canvas_context``），保证多轮
# 追问时模型引用的 [图N] / REF_xx 永远对应最新图池。

CANVAS_OUTPUT_CONTRACT = (
    "【输出格式硬性要求 · 覆盖任何技能里的报告格式】"
    "最终回答只能是 {\"cards\": [{\"title\": \"...\", \"prompt\": \"...\", "
    "\"refCode\": \"REF_xx\"}]} 这一段 JSON，"
    "不要 Markdown 标题、拆解表、企划表、解释、寒暄或代码块围栏。"
    "cards 数组每一项 = 一张画布卡片，prompt 是该卡片唯一一条完整生图提示词。"
    "这是持续对话：如果用户在追问里要求修改、删减或补充之前生成的卡片，"
    "请输出修订后的**完整** cards 列表（同一组卡片按相同顺序，便于对照）。"
)


class BatchCanvasAgent(BaseAgent):
    """批量画布文本生成的持续对话 Agent。"""

    name = "batch-canvas"
    tools = tools.select_tools(["skill_list", "skill_read"])

    def build_system_prompt(self, scope=None, skills=None, images=None,
                            canvas_context=None):
        parts = [
            "你是 Magpie 批量画布的提示词策划。这是围绕一张画布的持续对话："
            "用户会一问一答地调整提示词，你要结合之前的对话历史理解「改一下第二张」"
            "「再来一版更暖的」这类追问。",
            "用户已经把基准主图和参考图作为多模态图片附在消息里（可能没有图片），"
            "请**直接看图**，并严格按用户的要求写提示词。",
            "不要解释、不要寒暄，只输出提示词内容。不要套用任何预设风格、"
            "结构或模板，不要替用户脑补需求之外的方案。",
        ]
        ctx = canvas_context if isinstance(canvas_context, dict) else {}
        ref_lines = ctx.get("refLines") or []
        slot_lines = ctx.get("slotLines") or []
        parts.append("参考图与代号的对应关系（按槽位分类，全部附图都在消息里）：")
        parts.append("\n".join(ref_lines) if ref_lines else "（无参考图）")
        if slot_lines:
            parts.append("\n".join(slot_lines))
        count = ctx.get("count") or 0
        if count:
            parts.append(
                "本次最多输出 %d 张卡片；如果用户的需求里已经写好了一条完整提示词，"
                "就只输出这一条，不要擅自扩写成多组。如果 Skill 本身按参考图逐张对应产出"
                "（如传 N 张出 N 组），以 Skill 和用户的实际素材为准，不要为了凑数虚构额外方案。" % count)
        global_prompt = str(ctx.get("globalPrompt") or "").strip()
        if global_prompt:
            parts.append("画布全局提示词（供参考，不要原样重复）：" + global_prompt)
        if skills:
            parts.append(skills)
        parts.append(CANVAS_OUTPUT_CONTRACT)
        return "\n".join(parts)

    def run_streaming(self, db, bus, session_id, turn_id, message_id,
                      history, user_text, images=None, model=None,
                      scope=None, should_stop=None, skills=None, lib_path="",
                      canvas_context=None):
        messages = self.build_messages(
            history, user_text, images, scope=scope, skills=skills,
            canvas_context=canvas_context)
        return runner.run_turn(
            db, bus, session_id, turn_id, message_id, messages,
            self.tools, model, scope=scope, should_stop=should_stop,
            lib_path=lib_path or "", attached_images=images,
        )


def describe_scope(scope):
    """把检索范围写成人话，塞进系统提示。

    模型知道自己在查哪一片图库，答出来的 id 才是用户当前看得到的那批。
    """
    if not scope:
        return ""
    kind = scope.get("scope")
    folder_name = scope.get("folderName") or ""
    if kind == "all":
        return "整个主图库（所有文件夹的图片都在范围内）。"
    if kind == "current":
        if folder_name:
            return f"仅限当前项目「{folder_name}」里的图片；不要提到该项目之外的图片。"
        return "仅限当前项目（当前打开的文件夹）里的图片。"
    return ""


def describe_attached_images(images):
    """把「本轮附了哪些图」写成人话，塞进系统提示。

    为什么需要这一段
    ----------------
    用户从图库里把图钉进输入框、或者直接上传图片时，图片本身已经
    作为多模态内容附在这条用户消息里 —— 模型**能直接看到**。

    但系统提示里原本写着「涉及图库内容的问题，先调用工具查证」，模型
    看到「图库里的图」就条件反射去调 ``image_search``，把已经摆在眼前
    的图又搜了一遍。表现出来就是：明明图就在那里，助手却先说「我去找
    一找」，多绕一圈、还可能搜错一张。

    所以必须**明确告诉模型图已经附上了**，并且给出例外条款：只有当
    用户的请求指向的是「图库里其它图」时，才去检索。

    引用图要带上 id —— 用户在输入框里看到的就是这个 id，答的时候引
    用同一个 id 才对得上。

    还要说清「引用图 == 上传图」：两者在模型眼里没有区别，都是这条
    消息里的多模态内容。少了这一句，模型会以为图库引用的图「还需要
    去库里取」，于是又绕回检索。
    """
    images = images or []
    if not images:
        return ""

    names = []
    kinds = set()
    for image in images:
        if not isinstance(image, dict):
            continue
        kind = image.get("kind")
        kinds.add(kind)
        if kind == "library":
            ident = image.get("id")
            name = image.get("name")
            label = f"#{ident}" if ident is not None else ""
            if name:
                label = f"{label}（{name}）" if label else str(name)
            names.append(label or "图库图片")
        elif kind == "upload":
            # 上传的图也要给出 token —— 助手要把它挂到提示词卡片上时，
            # 传的就是这个 token（工具会把它导入进图库）。
            token = image.get("token")
            names.append(f"上传的图片（token {token}）" if token else "上传的图片")

    if not names:
        return ""

    listed = "、".join(names)
    source_note = ""
    if "library" in kinds and "upload" in kinds:
        source_note = (
            "\n- 其中带 id 的是从图库里引用过来的，带「上传的图片」的是"
            "本轮上传的。**两者对你完全一样** —— 都是这条消息里的图片，"
            "像素就在你眼前，不需要再去图库里取。"
        )
    elif "library" in kinds:
        source_note = (
            "\n- 这些是从图库里引用过来的图，但**它们已经附在这条消息里"
            "了**，像素就在你眼前，不需要、也不应该再去图库里取。"
        )

    return (
        "本轮用户消息已经附上了图片："
        f"{listed}。\n"
        "- 这些图你**已经能直接看到**（它们就在用户消息里，"
        "是真正的多模态图片内容），请直接看着它们做事。\n"
        "- **绝对不要**调用 image_search 去图库里把同一张图搜一遍 —— "
        "既多余，又可能搜到另一张同名的图。\n"
        "- 不要先说「我去找一找」「让我查一下」。用户要的是直接干活。\n"
        "- 只有当用户的问题指向的是**图库里其它图**（例如「再找几张"
        "类似的」「图库里还有哪些」「另一张那张呢」）时，才去调用检索工具。\n"
        "- 用户问的是图片的**元数据**（尺寸、格式、标签、评分、备注、"
        "所在文件夹）时，用 image_info 查这张图的记录 —— 那查的是资料，"
        "不是像素内容，不算重复检索。\n"
        "- 回答里提到这些图时，引用图片请用上面给出的 id。"
        f"{source_note}"
    )


# ── 注册表 ─────────────────────────────────────────────────────────────

AGENT_REGISTRY = {}


def register_agent(agent):
    """把一个 Agent 实例放进注册表。同名会覆盖。"""
    AGENT_REGISTRY[agent.name] = agent
    return agent


def get_agent(name=None):
    """按名字取 Agent；不传名字时返回默认的 ``chat``。"""
    if not name:
        name = "chat"
    agent = AGENT_REGISTRY.get(name)
    if agent is None:
        raise llm.ChatError(f"未知的 Agent：{name}")
    return agent


def list_agents():
    """给前端用的 Agent 清单。"""
    return [
        {"name": agent.name, "description": (agent.build_system_prompt() or "")[:120]}
        for agent in AGENT_REGISTRY.values()
    ]


# 注册内置 Agent。导入本模块即完成注册。
register_agent(ChatAgent())
register_agent(SkillCreatorAgent())
register_agent(BatchCanvasAgent())


# ──────────────────────────────────────────────────────────────────────
# 多模态消息构造
# ──────────────────────────────────────────────────────────────────────

def build_user_message(text, images):
    """构造一条 OpenAI 形状的用户消息。

    没有图片时 content 是纯字符串（兼容性最好）；有图片时 content 变成
    parts 数组，图片以 data URL 形式附在后面。

    图片在附上去之前会先过一遍 :mod:`magpie.chat.image_prep` ——
    缩到长边 1568px 并转 JPEG，否则大图的请求体会把上游读超时
    （用户看到的就像「助手没看图」）。
    """
    images = images or []
    if not images:
        return {"role": "user", "content": text or ""}

    parts = []
    if text:
        parts.append({"type": "text", "text": text})
    for image in images:
        prepared = prepare_image(image)
        if not prepared or not prepared.data_url:
            continue
        parts.append({
            "type": "image_url",
            "image_url": {"url": prepared.data_url},
        })
    if not parts:
        return {"role": "user", "content": text or ""}
    return {"role": "user", "content": parts}


def prepare_image(image):
    """把一张图片引用转成可发送的 :class:`PreparedImage`。

    ``image`` 是 ``{"kind": "upload", "token": ...}``（会话附件）或
    ``{"kind": "library", "id": 12}``（图库里的图）。读不到就返回
    ``None`` —— 让模型看不到这张图，而不是让整个请求失败。

    引用图与上传图走的是**同一条路**（缩放规则完全一致），
    所以「从图库引用的图」和「上传的图」在模型眼里没有区别。
    """
    if not isinstance(image, dict):
        return None

    path = image.get("path")
    if not path or not os.path.isfile(path):
        return None
    mime = image.get("mime") or mimetypes.guess_type(path)[0] or "image/png"
    return image_prep.prepare_file(path, mime)
