"""服务端强制的文本规则。

系统提示里有些话是**求模型听话**的（「不要先说『我去找一找』」）。模型
偶尔不听 —— 于是同样的失败会反复出现：明明图就在眼前，助手却先说
「我去找一找」，多绕一圈、还可能搜错一张。

凡是「能检测」的规则，都搬到这里来：服务端在结果落地前把违规的部分
处理掉。提示词里那一句就可以删掉。

放在一起是因为这类规则会一起变 —— 它们全都属于「模型输出的形状」，
而不是业务逻辑。
"""

from __future__ import annotations

import re


# 助手不该有的开场白。
#
# 这些短语表示「我要去检索了」。当本轮已经附了图时，模型说这句话就意味着
# 它打算多绕一圈 —— 而图就在消息里。
#
# 匹配用「短语 + 可选标点」，避免误伤正常句子里的「找一下」这类词。
_FORBIDDEN_OPENERS = (
    "我去找一找",
    "我来找一找",
    "让我查一下",
    "让我搜一下",
    "我去查一下",
    "我去搜一下",
    "让我找一下",
    "我去看看",
    "让我看看",
)

# 开场白后面可能跟着的标点与空白。
_OPENER_RE = re.compile(
    r"^\s*(?:好的|好|没问题|稍等|等等)?[，,、：:\s]*"
    r"(?:%s)\s*[，,。.!！~]?\s*" % "|".join(
        re.escape(word) for word in _FORBIDDEN_OPENERS))


def strip_forbidden_openers(text: str) -> str:
    """删掉答案开头的「我去找一找」式开场白。

    只动**开头**（最多连续几处），不动正文 —— 正文里提到「我找一找」
    可能是复述用户的话，那不是问题。

    返回处理后的文本；没有违规时原样返回。
    """
    if not text:
        return text
    result = str(text)
    # 最多清 3 处 —— 不会出现「连续三句都是开场白」的情况，清多了反而
    # 说明判定有问题。
    for _ in range(3):
        stripped = _OPENER_RE.sub("", result, count=1)
        if stripped == result:
            break
        result = stripped
    return result.lstrip()


def contains_forbidden_opener(text: str) -> bool:
    """答案开头有没有「我去找一找」式开场白。"""
    return bool(text) and bool(_OPENER_RE.match(str(text)))


# 英文单词的正则（用于生图提示词的长度下限）。
_WORD_RE = re.compile(r"[A-Za-z][A-Za-z'\-]*")


def count_english_words(text: str) -> int:
    """数一段文本里的英文单词数。

    生图提示词是喂给英文生图模型的 —— 一段 12 个词的「提示词」几乎
    不可能生成可用图。这个下限是可以机械判定的，所以放在服务端强制，
    而不是靠提示词里写「至少 60 个英文单词」。
    """
    return len(_WORD_RE.findall(str(text or "")))
