"""把一大段提示词**拆成一张张卡片**的提示词。

这一层是**纯字符串处理** —— 不调 LLM、不碰数据库、不认识「模型」
是什么。它只回答一个问题：

    「用户粘进来的这一大坨东西，是几组提示词？」

为什么单独成一层：这个项目里有**两处**要做同一件事 ——

  * 图库助手写完提示词后，用「裂变成卡片」把它切成卡片
    （``chat/tools.py`` 的 ``split_prompts``）；
  * 批量画布上的提示词框，用户粘一段助手写的提示词，直接
    「裂变成卡片」（不经过助手）。

两处各写一份切分规则，迟早会漂移 —— 助手能切开的那几种形状，
画布上切不开，用户会觉得「同样的东西两边表现不一样」。所以规则
**只写一份**，两边都调它。

支持的形状（按优先级从高到低）：

    1. ``{"cards": [{"title": ..., "prompt": ..., "refCode": ...}]}``
       —— **助手产出的就是这种**（见 ``skills/builtin/batch-fission``）。
    2. ``[{"prompt": ...}, ...]`` —— 裸数组。
    3. ``{"prompt": ...}`` —— 单个对象。
    4. 带编号的多行文本（``1. ...`` / ``1、...`` / ``【1】...``）。
    5. 每行以 ``[图N]`` 开头 —— 提示词自己的约定（``[图1]`` 是主图）。
    6. 按空行分段 —— 最后的兜底。

每段都会尽量带上它的**标题**和**参考图代号**（``refCode``）——
卡片在画布上要有名字，用户才认得出哪张是哪张。
"""

from __future__ import annotations

import json
import re


# 编号列表：``1. `` / ``1、`` / ``1) `` / ``【1】`` / ``#1: ``。
_NUMBER_RE = re.compile(
    r"^\s*(?:\d+[\.\、)]|【\d+】|#\d+[：:]|\d+\s*[\.、)]\s)")

# 每行以 ``[图N]`` 开头（``[图 1]`` / ``@图1`` 也认）。
_FIGURE_RE = re.compile(r"^\s*(?:\[图\s*\d+\s*\]|@图\s*\d+)")

# ``[图1]`` / ``[图片 1]`` / ``@图1`` —— 用来判断一段提示词是不是引用了主图。
#
# ``@图N`` 是**画布上那个「插入变量」按钮**插进来的写法（``@图1``、
# ``@图2``）。它跟 ``[图N]`` 指的是同一张图，只是排版不同 ——
# 所以判定「这段提示词认不认得图1」时，两种写法都得认。
#
# 少了这一条，用户用画布上的按钮插了变量之后，
# ``mentions_main_image`` 会说「没提到主图」，
# ``referenceBlock`` 也就建不出来 —— 模型根本不知道「图1」是哪张图。
_MARKER_RE = re.compile(r"(?:\[图(?:片)?\s?\d{1,2}\s?\]|@图\s?\d{1,2})")

# ``{"cards": [...]}`` 这种形状的键。
_CARDS_KEYS = ("cards", "prompts", "items", "list")


def normalize(raw):
    """把用户粘进来的东西洗成一个「列表 of dict」的形状。

    返回 ``[{"title": str, "prompt": str, "refCode": str}, ...]``。

    洗不出来（比如粘进来的是一整段散文）时返回 ``[]`` —— 调用方
    负责给用户一句说得清楚的提示，而不是塞一堆空卡片。
    """
    if raw is None:
        return []
    if isinstance(raw, (list, tuple)):
        out = []
        for item in raw:
            if isinstance(item, dict):
                out.append(_entry(item))
            else:
                text = str(item or "").strip()
                if text:
                    out.append({"title": "", "prompt": text, "refCode": ""})
        return [e for e in out if e["prompt"]]

    text = str(raw).strip()
    if not text:
        return []

    # 1) 助手产出的 ``{"cards": [...]}``。
    stripped = _strip_fence(text)
    if stripped.startswith("{"):
        data = _load_json(stripped)
        if isinstance(data, dict):
            for key in _CARDS_KEYS:
                value = data.get(key)
                if isinstance(value, (list, tuple)):
                    return [e for e in
                            (_entry(i) if isinstance(i, dict)
                             else {"title": "", "prompt": str(i or "").strip(),
                                   "refCode": ""}
                             for i in value) if e["prompt"]]
            # 单个对象 —— 一组提示词。
            if "prompt" in data:
                entry = _entry(data)
                return [entry] if entry["prompt"] else []

    # 2) 裸数组。
    if stripped.startswith("["):
        data = _load_json(stripped)
        if isinstance(data, list):
            return normalize(data)

    # 3) 编号列表。
    chunks = re.split(r"\n(?=\s*(?:\d+[\.\、)]|【\d+】|#\d+[：:]))", text)
    if len(chunks) > 1:
        out = []
        for chunk in chunks:
            body = _strip_number(chunk)
            if body:
                out.append({"title": "", "prompt": body, "refCode": ""})
        if out:
            return out

    # 4) 每行以 ``[图N]`` 开头 —— 每行一组。
    chunks = re.split(r"\n(?=\s*\[图\s*\d+\s*\])", text)
    if len(chunks) > 1:
        out = []
        for chunk in chunks:
            body = chunk.strip()
            if body:
                out.append({"title": "", "prompt": body, "refCode": ""})
        if out:
            return out

    # 5) 兜底：按空行分段。
    out = []
    for chunk in text.split("\n\n"):
        body = chunk.strip()
        if body:
            out.append({"title": "", "prompt": body, "refCode": ""})
    return out


def split_segments(raw):
    """只要提示词正文 —— 一段一段。

    ``chat/tools.py`` 的 ``split_prompts`` 只要正文（标题它自己起），
    所以给它一个更窄的入口。
    """
    return [entry["prompt"] for entry in normalize(raw)]


def title_for(entry, index):
    """给一张卡片起个名字。

    优先用这一段自带的标题；没有就用提示词的第一行（截短）——
    标题是给用户在画布上认卡片用的，第一行最能说明这组提示词
    在干嘛。
    """
    title = str(entry.get("title") or "").strip()
    if title:
        return title[:40]
    prompt = str(entry.get("prompt") or "").strip()
    first = prompt.splitlines()[0] if prompt else ""
    base = first[:24].strip()
    if not base:
        base = "卡片 %d" % (index + 1)
    return base


def mentions_main_image(prompt):
    """这段提示词里有没有 ``[图N]`` 这种引用标记。

    有标记才说明它认得「图1 是主图」这件事 —— 画布据此决定要不要
    把参考图挂上去。
    """
    return bool(_MARKER_RE.search(str(prompt or "")))


def _entry(item):
    """一个 dict → 一个规整的 entry。"""
    prompt = str(item.get("prompt") or "").strip()
    if not prompt:
        # 有的形状只有 ``text`` / ``content`` 字段。
        prompt = str(item.get("text") or item.get("content") or "").strip()
    return {
        "title": str(item.get("title") or "").strip(),
        "prompt": prompt,
        "refCode": str(item.get("refCode") or item.get("ref_code")
                       or item.get("code") or "").strip(),
    }


def _strip_fence(text):
    """剥掉 ```` ```json ```` 这种代码块围栏。"""
    return re.sub(r"^```(?:json)?\s*|\s*```$", "", text).strip()


def _load_json(text):
    """解析 JSON —— 解析不了就返回 ``None``（不抛）。"""
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return None


def _strip_number(chunk):
    """去掉一段开头的编号 —— 卡片标题会另起一个。"""
    return _NUMBER_RE.sub("", chunk, count=1).strip()
