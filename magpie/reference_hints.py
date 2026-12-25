#!/usr/bin/env python3
"""
Keep the machine-written reference mapping out of the user's prompt.

The composer spells out what ``[图片 1 ]的椅子`` means, because the marker
alone does not tell a model *what* sits inside the picture::

    Reference mapping:
    "the 椅子 in image 1" refers to the 椅子 shown in image 1.

That block is written for the *model*, not for the person: it must reach the
upstream request, and it must never reach the prompt the user typed.

Before this module existed the block was glued onto the prompt before the
task was created (``ai-input-bar.js`` → ``submit()``), so the task row — and
with it the "以当前提示词再次生成" button, which rebuilds the composer
payload from the task row (``task_prefill.build_task_prefill_data``) — carried
the block as well. Filling the composer back in therefore showed the user
their own prompt *plus* the machine-written block.

The block now travels beside the prompt, and the two are joined only where
the upstream request is built. ``split_reference_block`` is what recognises
the block again, so a task created by an older build — whose prompt still has
the block glued on — is cleaned up on the way out.
"""

import re

# The header the composer writes. The Chinese variant belongs to the
# Chinese-first model families (Seedream and friends).
HEADER_EN = "Reference mapping:"
HEADER_ZH = "参考图说明："

# The block is the header plus its mapping lines. It is appended to the
# prompt with two blank lines in front of it, and every line of it starts
# with a double quote (the English wording) or reads like a Chinese sentence
# (the Chinese wording).
_BLOCK_RE = re.compile(
    r"\n{2,}(?:" + re.escape(HEADER_EN) + r"|" + re.escape(HEADER_ZH) + r")"
    r"(?:\n[^\n]*)*\s*\Z"
)

# The English wording: ``"the X in image N" refers to the X shown in image N.``
_LINE_EN_RE = re.compile(
    r'^"the (?P<subject>.+?) in image (?P<number>\d{1,2})" refers to '
    r"the (?P<subject2>.+?) shown in image (?P<number2>\d{1,2})\.\s*$"
)

# The Chinese wording: ``图N的X指的是图N画面中的X主体。``
_LINE_ZH_RE = re.compile(
    r"^图(?P<number>\d{1,2})的(?P<subject>.+?)指的是"
    r"图(?P<number2>\d{1,2})画面中的(?P<subject2>.+?)主体。\s*$"
)


def split_reference_block(prompt):
    """Split a prompt into ``(user_prompt, reference_block)``.

    ``reference_block`` is empty when the prompt carries no block, and
    ``user_prompt`` is the prompt unchanged in that case.
    """
    text = str(prompt or "")
    if not text:
        return "", ""

    match = _BLOCK_RE.search(text)
    if not match:
        return text, ""

    block = match.group(0).strip()
    user_prompt = text[:match.start()].rstrip()
    return user_prompt, block


def strip_reference_block(prompt):
    """The prompt without the machine-written reference block.

    This is what the composer has to show the user again — the block is
    generated on the way to the model, so it is never part of what the
    person wrote.
    """
    return split_reference_block(prompt)[0]


def build_reference_block(prompt, refs, vendor):
    """The reference block for a prompt, in the wording of the model family.

    This mirrors the composer's ``buildReferenceHints``
    (``ai-input-bar.js``), so the block that reaches the upstream request
    reads the same whether it was built in the browser or on the server.

    ``refs`` is the list of attached pictures; a marker that points at a
    picture that is not attached is ignored.
    """
    text = str(prompt or "")
    total = len(refs) if isinstance(refs, (list, tuple)) else 0
    if not text or not total:
        return ""

    hints = []
    seen = set()
    # The marker may be spelled two ways:
    #
    #   * ``[图1]`` / ``[图片 1 ]`` —— the composer's spelling, and the one
    #     the LLM writes;
    #   * ``@图1`` —— what the canvas' "insert variable" button writes.
    #
    # Both point at the *same* picture (the n-th attached one), so both have
    # to produce a mapping line. Without the ``@`` alternative the block
    # comes out empty and the model is never told what "图1" is.
    #
    # The ``@`` spelling carries a **gloss** in brackets — ``@图1(基准主图)``
    # — so the gloss is consumed *by the marker branch* and the subject that
    # follows it is read normally. The subject is what comes after the
    # possessive: ``@图1(基准主图) 的剃须刀`` is about the *剃须刀* that
    # sits in picture 1, not about the gloss.
    #
    # The ``[图N]`` branch consumes nothing extra, so a subject that happens
    # to contain brackets still reads the way it always did.
    pattern = re.compile(
        r"(?:\[图(?:片)?\s?(\d{1,2})\s?\]"
        r"|@图\s?(\d{1,2})\s*(?:[(（][^)）]{0,20}[)）])?)"
        r"\s*(?:的|中的|里的|内的)\s*"
        r"([^\s，。！？、,.!?;；:：\[\]]{1,20})"
    )
    for match in pattern.finditer(text):
        number = int(match.group(1) or match.group(2))
        if number < 1 or number > total:
            continue
        subject = match.group(3).strip()
        if not subject:
            continue
        key = (number, subject)
        if key in seen:
            continue
        seen.add(key)
        hints.append((number, subject))

    if not hints:
        return ""

    chinese = _is_chinese_vendor(vendor)
    lines = []
    for number, subject in hints:
        if chinese:
            lines.append("图{0}的{1}指的是图{0}画面中的{1}主体。".format(
                number, subject))
        else:
            lines.append(
                '"the {0} in image {1}" refers to the {0} shown in image {1}.'
                .format(subject, number))

    header = HEADER_ZH if chinese else HEADER_EN
    return "\n\n" + header + "\n" + "\n".join(lines)


def _is_chinese_vendor(vendor):
    """Whether the model family reads Chinese numbers.

    Seedream (豆包) and the other Chinese-first models phrase the reference
    in Chinese; GPT Image and Gemini phrase it in English.
    """
    key = str(vendor or "").lower()
    return key in ("bytedance", "zhipu", "qwen", "wan", "baidu", "minimax")


def parse_reference_block(block):
    """The references a block spells out, as ``[{number, subject}]``.

    Used by the tests and by anything that has to reason about the block
    itself rather than pass it on.
    """
    text = str(block or "").strip()
    if not text:
        return []

    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines:
        return []
    header = lines[0]
    if header not in (HEADER_EN, HEADER_ZH):
        return []

    references = []
    for line in lines[1:]:
        match = _LINE_EN_RE.match(line) or _LINE_ZH_RE.match(line)
        if not match:
            continue
        number = int(match.group("number"))
        subject = match.group("subject").strip()
        if subject and match.group("subject2").strip() == subject \
                and int(match.group("number2")) == number:
            references.append({"number": number, "subject": subject})
    return references
