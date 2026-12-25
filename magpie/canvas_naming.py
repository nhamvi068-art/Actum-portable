"""从提示词里抓「主体名」—— 给批量画布自动起名。

画布的名字原来是「批量画布 2026/12/2 14:49:34」这种时间戳。用户
在历史列表里一眼认不出哪张是哪张 —— 他记得的是**这批图是给什么
东西做的**，不是「我是几点创建的」。

这个模块回答一个问题：

    「这组提示词在说什么东西？」

为什么不调 LLM：

  * 命名发生在**每张卡片写进来**的那一刻 —— 一次裂变可能写进来
    十几张卡，每张都调一次模型既慢又贵；
  * 提示词的头部是**结构化的**（``【图 01｜核心总览：旗舰轻奢笔形
    美甲打磨机｜…】``），主体名就在冒号后面 —— 规则就能抓到，
    不必让模型再读一遍几百字的正文；
  * 抓不到的时候**就该抓不到** —— 宁可保留时间戳，也不要给画布
    起一个胡编的名字（「视觉焦点」「测试」这种）。

规则按可信度从高到低：

  1. **「核心总览」卡的头部冒号** —— 核心总览卡写的正是整张画布
     的主体（「旗舰轻奢笔形美甲打磨机」）。
  2. **任一卡的头部冒号** —— 值必须**不是**通用词（「纯静物」
     「场景调性参考图」这些是结构标签，不是主体）。
  3. **卡片标题的共同前缀** —— 「手机壳 1」「手机壳 2」→ 手机壳。
  4. **项目（文件夹）名** —— 用户自己命名的项目（「剃须刀」）。
     「测试」「空」这种通用名要排除。
  5. **正文里提示词自己声明的主体** —— 「…手机壳成为全画绝对视觉
     焦点」；主体就贴在「焦点」这个词的两边。
  6. **跨整张画布统计的产品名词** —— 主体会在每一张卡里都出现，
     出现得最多的那个名词就是它。
  7. **每张卡都出现的那个名词** —— 不依赖固定词表也认得出主体
     （「胶囊电暖器」这种不在词表里的产品靠这条）。
  8. **英文提示词里 ``[图1]`` 后面那个名词** —— AI 裂变出来的
     英文提示词没有中文头部，只能从产品名下手。

每条规则都返回 ``(名字, 来源)``；全都不成立就是 ``("", "")`` ——
调用方据此**不命名**，保留原来的名字。
"""

from __future__ import annotations

import re


# 画布名的长度上限 —— 历史列表里一行放不下太长的东西。
MAX_NAME_CHARS = 24

# 这些是**结构标签**，不是主体。
#
# 「分支 C：纯静物」里的「纯静物」说的是「这张图有没有人」，
# 不是「这张图拍的是什么」。拿它当名字毫无意义。
GENERIC_SUBJECTS = {
    "纯静物", "有人物", "局部手部", "静物", "人物", "手部", "纯摄影",
    "产品", "无", "空", "测试", "主图", "细节图", "场景图", "对应构图图",
    "核心总览", "纯产品调性", "场景调性", "纯产品调性轨", "场景调性轨",
    "产品调性轨", "纯产品暗调棚拍", "纯白画布", "场景自然光", "纯摄影无框",
    "纯产品棚拍调性", "场景实拍调性", "跨轨协同", "场景调性参考图",
    "人物场景调性参考图", "人物场景调性", "产品参考图", "人物参考图",
    "调性参考图", "纯产品调性轨", "纯产品调性 + 产品", "纯产品 + 产品",
    "分支 a", "分支 b", "分支 c", "场景调性轨", "纯产品棚拍",
    "纯产品暗调", "场景实拍", "人物使用场景", "焦点", "重心", "终点",
    "中心", "主体", "主角", "画面", "视觉",
}

# 项目（文件夹）名里的通用词 —— 这些项目名当画布名毫无信息量。
GENERIC_FOLDERS = {
    "测试", "测试2", "测试3", "测试4", "空", "未分类", "所有图片",
    "默认", "新建", "无", "默认项目",
}

# 卡片标题里的通用词 —— 靠它们取共同前缀只会得到废话。
GENERIC_TITLE_WORDS = {
    "shot", "图", "卡片", "主图", "细节", "细节图", "场景", "构图",
    "对应构图图", "图片", "分镜", "生成", "prompt", "未命名", "第", "个",
}

# 中文**产品名词** —— 正文里认出这些字样，才知道说的是什么东西。
#
# 只收**两个字以上**的 —— 单字（「机」「表」「盘」）在中文里太常见，
# 「锁定」「仪表」「视觉表」都会误命中。
#
# 也**不收部件词**（底座、支架、地垫…）—— 它们是产品的一部分，
# 不是产品本身：「一台落地扇的底座」说的是风扇，不是底座。
PRODUCT_NOUNS = (
    "美甲打磨机", "太阳能云台摄像机", "太阳能套装", "云台摄像机",
    "电动剃须刀", "磨刀石", "削皮器", "电动牙刷", "吹风机", "行李箱",
    "马克杯", "智能手表", "无线耳机", "蓝牙音箱", "手机壳", "气垫盒",
    "包装盒", "磨刀器", "剃须刀", "体脂秤", "标牌架", "儿童锁",
    "刀叉勺", "酱料杯", "手冲壶", "保温杯", "咖啡杯", "钱包",
    "手机", "粉扑", "礼盒", "台灯", "音箱",
    "耳机", "手表", "键盘", "鼠标", "水壶", "蜡烛", "地毯", "餐盒",
    "饭盒", "风扇", "暖风机", "鞋架", "挂钩", "收纳盒", "牙线棒",
    "化妆镜", "粉底液", "口红", "精华液", "面膜", "洗发水", "沐浴露",
    "护手霜", "面霜", "防晒霜", "香水", "首饰盒", "鞋盒",
    "水杯", "摄像头", "显示器", "充电器",
    "充电宝", "数据线", "锅具",
    "刀具", "砧板", "保鲜盒", "马克杯", "落地灯", "吊灯",
)

_NOUN_RE = re.compile("|".join(sorted(PRODUCT_NOUNS, key=len, reverse=True)))

# 英文提示词里常见的**产品名词**（AI 裂变走这条路）。
EN_PRODUCT_NOUNS = {
    "wallet", "phone", "case", "box", "bottle", "mug", "lamp", "knife",
    "sharpener", "camera", "tracker", "charger", "speaker", "headphones",
    "watch", "brush", "cleaner", "vacuum", "scale", "lock", "sign",
    "stand", "jar", "cup", "heater", "fan", "holder", "organizer",
    "cream", "palette", "sponge", "powder", "comb", "diffuser",
    "backpack", "lamp", "keyboard", "mouse", "monitor",
}

# 提示词头部：``【…】`` 或 ``[…]``。
_HEADER_RE = re.compile(r"^\s*[【\[]([^】\]]*)[】\]]")

# 「全角冒号」—— **只认全角**。
#
# 半角冒号在画幅里到处都是（``3:4 竖版``），拿它当分隔符会抓出
# 「4 竖版」这种废话。
_COLON = "："

# 头部里用来切段的竖线。
_SEGMENT_SPLIT = re.compile(r"[｜|]")

# 「东西」的**尾字** —— 中文里表示「这是个物件」的收尾字。
#
# 用它来判断一段短语**收在**什么名词上：「…的机身」收在「机身」，
# 「…的手机壳」收在「手机壳」。
_OBJECT_TAIL_CHARS = (
    "器机盒壳杯壶罐瓶台架垫桌椅扇灯表秤锁刀笔袋箱包镜盘碗勺叉刷"
    "毯座钟套球柱车船伞枕被膏霜液粉油蜡盐糖茶酒奶蛋肉"
)

# 名字开头的孤立序号 —— 「4 机旗舰太阳能套装」里的「4」。
_LEADING_INDEX = re.compile(r"^\d{1,2}\s*[.、]?\s*")

# 物件名词短语 —— 一串中文，后面跟一个「东西」尾字。
#
# 尾字后面**要么不是中文**（短语到此为止），**要么是「的」**
# （「手机壳的机身」—— 主体是「手机壳」，「的机身」是它的部分）。
#
# 尾字后面跟别的中文（「镜头台与侧边」）说明那不是这段话的落点。
_OBJECT_NOUN = re.compile(
    r"([一-鿿]{1,12}[" + _OBJECT_TAIL_CHARS + r"])(?![一-鿿]|的)")

#
# 「腰侧自然牵拉出斜向细腻褶痕」收在「褶痕」上，那是面料的效果，
# 不是「这批图是给什么做的」。
_NOT_A_PRODUCT = re.compile(
    r"(?:褶痕|折痕|边框|面料|台面|地面|墙面|背景|前景|侧面|正面|背面|"
    r"轮廓|边缘|光影|色调|质感|纹理|纹路|肌理|缝线|线头|印字|文字|"
    r"字体|留白|氛围|调性|参数|细节|局部|效果|投影|阴影|高光|反光|"
    r"褶皱|纤维|织纹|编织纹|包边|接口|按键|旋钮|铭牌|标识|标贴|"
    r"扶手|框架|挡板|围挡|脚架|支架|底座|托盘|底盘|底板|垫片|"
    r"轨|轴|杆|柄|柄部|桶身|杯身|瓶身|盖子|旋塞|阀门|"
    r"锁定|锁死|严格锁|色彩锁|色调锁|尺寸锁|比例锁|物理尺寸)$")

# 「成为焦点」这类**引导词** —— 主体就贴在它的**前面**。
#
# 中间的修饰词可以有好几个 —— 「成为全画绝对视觉焦点」、
# 「成为画面视觉唯一焦点」。
_FOCUS_LEAD = re.compile(
    r"(?:成为|作为)\s*"
    r"(?:(?:全画|画面|整幅|绝对|全片|视觉|空间视觉|全局|构图|唯一)\s*){0,3}"
    r"(?:视觉)?\s*"
    r"(?:焦点|终点|中心|重心|主体|主角|视觉锚点|锚点)")

# 「焦点锁死于 X」这类**承接词** —— 主体贴在它的**后面**。
_FOCUS_HEAD = re.compile(
    r"(?:视觉)?\s*"
    r"(?:焦点|终点|中心|重心|主体|主角|视觉锚点|锚点)\s*"
    r"(?:为|是|在|于|落在|锁定|锁死于|高度锁定|死锁在)")

# 英文提示词里 ``[图1]`` 后面跟着产品名。
_EN_FIGURE_RE = re.compile(r"\[\s*图\s*1\s*\]\s*((?:[a-zA-Z-]+\s*){0,6})")

# 修饰词边界 —— 名词前面的形容词一般到这些词为止。
_MODIFIER_SPLIT = re.compile(
    r"[，。；、\s]|以及|和|与|在|上|的|呈|为|是|被|把|让|使|以|由|从|到|对")

# 这些词开头的片段是噪音 —— 「作为厨电金属旋钮与磨刀器」里的
# 「作为厨电金属旋钮」不该进名字。
_NOISE_MODIFIER_WORDS = {
    "作为", "呈现", "表达", "代表", "严格", "保持", "忠于", "对应",
    "复刻", "拍摄", "画面", "整体", "构图", "主体", "焦点", "重心",
    "视觉", "产品", "完全", "绝对", "精准", "高清", "真实", "细腻",
    "光影", "色彩", "色调", "质感", "细节", "元素", "部分", "单品",
    "该", "这", "那", "它", "其",
}

# 这些词结尾的名词短语是噪音 —— 「卖点视觉表」「仪表」不是主体。
_NOISE_TAILS = ("视觉表", "卖点", "仪表", "表情", "焦点", "重心", "终点")

# 修饰词的**紧邻窗口** —— 名词前面这几个字里才有它的修饰词。
#
# 「斜立于木质棋格上的深咖与落日橘红渐变编织手机壳」里，
# 「手机壳」前面紧挨着的是「渐变编织」；再往前就是别的句子了。
MODIFIER_WINDOW = 14

# 修饰词里不该出现的**动词/代词** —— 抓到这些说明抓到的是句子的
# 谓语部分，不是修饰词（「捕捉其正举起手机」）。
_BAD_MODIFIER_CHARS = re.compile(
    r"[将把被让使给对从到向于其正则在并且然后接着而但所以因为进行]"
    r"|举起|握住|贴近|置于|呈现|捕捉|定格|定格在|看向|朝向|位于|站在")

# 名字里不该有的分隔词 —— 「4 机旗舰太阳能套装与本地中枢」里
# 「与本地中枢」是另一件事，砍掉更干净。
_NAME_CLAUSE_SPLIT = re.compile(r"\s*[&与和]\s*")


def _clean(value, limit=MAX_NAME_CHARS):
    """把抓到的东西收拾成一个能当名字用的短句。"""
    text = str(value or "").strip()
    text = text.strip(" 　\t\r\n「」『』“”\"'（）()【】[]")
    text = text.rstrip("。．.、，,；;：:")
    if len(text) > limit:
        text = text[:limit].rstrip(" 　·・-—/、，,；;")
    if not text:
        return ""
    if text.lower() in GENERIC_SUBJECTS:
        return ""
    # 至少得有一个真正的字 —— 纯数字、纯符号不是名字。
    if not re.search(r"[一-鿿A-Za-z]", text):
        return ""
    return text


def _shorten_clause(text):
    """砍掉名字后面的次要分句。

    「4 机旗舰太阳能套装与本地中枢」→「4 机旗舰太阳能套装」

    只在「与/和/&」**两边都够长**的时候才砍 —— 「机旗舰太阳能套装」
    这种砍完只剩一个字，说明砍错了。
    """
    value = str(text or "").strip()
    if not value:
        return ""
    parts = [p.strip() for p in _NAME_CLAUSE_SPLIT.split(value)]
    if len(parts) < 2:
        return value
    for part in parts:
        if len(part) >= 4:
            return part
    return value


def header_of(card):
    """这张卡提示词的**头部**（括号里那一段）—— 没有就返回空串。

    **只取括号里那一段** —— 真实提示词常常是「``【Shot 01｜…】``
    后面紧跟着正文」，不截断的话会把正文也当成头部。
    """
    prompt = str(card.get("prompt") or "")
    head = prompt.split("\n", 1)[0]
    match = _HEADER_RE.match(head)
    return match.group(1) if match else ""


def subject_from_header(header):
    """从提示词头部抓主体名。

    ``图 01｜核心总览：旗舰轻奢笔形美甲打磨机｜纯产品调性轨｜…``
    → ``旗舰轻奢笔形美甲打磨机``

    返回 ``(名字, 来源)``；抓不到就是 ``("", "")``。
    """
    if not header:
        return "", ""
    for segment in _SEGMENT_SPLIT.split(header):
        if _COLON not in segment:
            continue
        value = _clean(segment.split(_COLON, 1)[1])
        if not value:
            continue
        value = _shorten_clause(value)
        value = _clean(value)
        if value:
            return value, "header-colon"
    return "", ""


def subject_from_titles(titles):
    """从一组卡片标题里取共同前缀。

    「手机壳 1」「手机壳 2」「手机壳 3」→ ``手机壳``

    返回 ``(名字, 来源)``；没有共同前缀就是 ``("", "")``。
    """
    cleaned = []
    for raw in titles or []:
        text = str(raw or "").strip()
        if not text:
            continue
        # 去掉结尾的序号 —— 「手机壳 1」→ 「手机壳」。
        text = re.sub(r"[\s_\-—]*\d+$", "", text).strip()
        if text:
            cleaned.append(text)
    if len(cleaned) < 2:
        return "", ""
    prefix = cleaned[0]
    for text in cleaned[1:]:
        while prefix and not text.startswith(prefix):
            prefix = prefix[:-1]
    prefix = prefix.strip()
    # 「【图 0」这种 —— 是被截断的提示词头部，不是一个名字。
    if prefix[:1] in "【[":
        return "", ""
    prefix = _clean(prefix)
    if len(prefix) < 2:
        return "", ""
    if prefix.lower() in GENERIC_TITLE_WORDS:
        return "", ""
    return prefix, "title-prefix"


def _modifier_before(text, position):
    """名词前面的修饰词 —— 「深咖与落日橘红渐变编织手机壳」的修饰部分。

    返回 ``""`` 或一段干净的修饰词。

    只看名词**紧邻**的十几个字 —— 再往前就是别的句子了（「捕捉其
    正举起手机」里的「捕捉其正举起」不是修饰词）。
    """
    prefix = text[:position]
    if not prefix:
        return ""
    # 只看紧邻的窗口 —— 再往前就是另一个分句了。
    prefix = prefix[-MODIFIER_WINDOW:]
    chunks = _MODIFIER_SPLIT.split(prefix)
    for chunk in reversed(chunks):
        chunk = chunk.strip(" 　·・-—/、，,；;")
        if not chunk:
            continue
        if chunk in _NOISE_MODIFIER_WORDS:
            continue
        # 动词/代词说明抓到的是谓语，不是修饰词。
        if _BAD_MODIFIER_CHARS.search(chunk):
            return ""
        # 太长说明抓到的是一整句话，不是修饰词。
        if len(chunk) > 10:
            break
        return chunk
    return ""


def _noun_occurrences(text):
    """正文里所有产品名词及其位置。"""
    found = []
    for match in _NOUN_RE.finditer(text):
        noun = match.group(0)
        if any(noun.endswith(tail) for tail in _NOISE_TAILS):
            continue
        found.append((noun, match.start()))
    return found


def _focus_subject(body):
    """从正文里读出**提示词自己声明的主体**。

    两种写法：

      * ``…的手机壳成为全画绝对视觉焦点`` —— 主体在关键词**前面**；
      * ``视觉焦点高度锁死于 X``            —— 主体在关键词**后面**。

    做法是从关键词**往两边看**，取**最近的那个物件名词** —— 而不是
    把关键词前面的整句话都当成主体（「宽幅橙铜色镜头台与侧边亮橙色
    按键边框在深暗木墙映衬下跃然」是半句话，主体只是它尾巴上的
    那个东西）。

    返回 ``(名字, 来源)``；认不出就是 ``("", "")``。
    """
    if not body:
        return "", ""

    for match in _FOCUS_LEAD.finditer(body):
        value = _subject_near(body, match.start(), match.end())
        if value:
            return value, "body-focus"

    for match in _FOCUS_HEAD.finditer(body):
        value = _subject_near(body, match.end(), match.start())
        if value:
            return value, "body-focus"

    return "", ""


# 主体与关键词之间允许隔多远 —— 超过这个距离就不是同一件事了。
SUBJECT_SEARCH_WINDOW = 60


def _subject_near(body, start, end):
    """在关键词**旁边**找最近的那个物件名词。

    ``start`` / ``end`` 是关键词的起止位置；主体在 ``[start, end]``
    之外，两边都找，**近的优先**。
    """
    best = ""
    best_distance = SUBJECT_SEARCH_WINDOW + 1

    # 关键词**后面**（``start`` 那一侧）。
    window = body[end:end + SUBJECT_SEARCH_WINDOW]
    for found, position in _object_nouns(window):
        if position < best_distance:
            best, best_distance = window[position:position + len(found)], position

    # 关键词**前面**（``end`` 那一侧）。
    window = body[max(0, start - SUBJECT_SEARCH_WINDOW):start]
    for found, position in _object_nouns(window):
        distance = len(window) - position
        if distance < best_distance:
            best, best_distance = window[position:position + len(found)], distance

    if not best:
        return ""
    return _clean(_trim_subject_phrase(best))


def _object_nouns(text):
    """文本里所有**物件名词**及其位置。

    物件名词 = 以一个「东西」尾字结尾的名词（「手机壳」「电暖器」
    「胶囊电暖器」）。

    用**扫描**而不是一条大正则 —— 正则里的 ``[一-鿿]{1,12}`` 太贪心，
    常常跨过分句把半句话都吞进来（「镜头台与侧边」）。

    做法：从每个「东西」尾字**往回**看，最多看 12 个字；那串字
    就是名词本身（「日落渐变芳纶纤维编织手机壳」）。
    """
    found = []
    for index, char in enumerate(text):
        if char not in _OBJECT_TAIL_CHARS:
            continue
        # 往回看 —— 最多 12 个字。
        start = index
        limit = max(0, index - 12)
        while start > limit and _is_cjk(text[start - 1]):
            start -= 1
        noun = text[start:index + 1]
        # 单字不成名 —— 「机」「表」太常见（「锁定」「仪表」）。
        if len(noun) < 2:
            continue
        # 后面还跟着中文 —— 这个尾字不是这段话的落点。
        after = text[index + 1:index + 2]
        if after and _is_cjk(after) and after != "的":
            continue
        if _NOT_A_PRODUCT.search(noun):
            continue
        found.append((noun, start))
    return found


def _is_cjk(char):
    """这个字符是不是汉字。"""
    return bool(char) and "一" <= char <= "鿿"


def _trim_subject_phrase(phrase):
    """把主体短语收拾干净。

    「装有深褐底色日落渐变芳纶纤维编织手机壳的机身」
    → ``深褐底色日落渐变芳纶纤维编织手机壳``

    做三件事：

      1. **去掉开头的动词残渣** —— 「装有」「装着」「摆放着」。
      2. **剥掉结尾的结构尾巴** —— 「…的机身」「…的本体」里的
         「机身」「本体」不是产品，是**产品身上的部分**。
      3. **必须收在物件名词上** —— 「腰侧自然牵拉出斜向细腻褶痕」
         收在「褶痕」上，那是**表面效果**，不是产品 —— 认不出
         产品就返回空串，宁可这个名字留空。
    """
    value = str(phrase or "").strip()
    if not value:
        return ""
    # 去掉开头的动词。
    value = re.sub(r"^(?:装有|装着|摆放着|呈现着|展示着|定格于|定格在|"
                    r"呈现|展示|定格|放置|摆放在|置于)", "", value).strip()
    # 结尾的「的机身 / 的本体」—— 「机身」是部件，不是产品。
    value = re.sub(r"的(?:机身|本体|外壳|表面|外形|主体)$", "", value).strip()
    # 只在**分句边界**上切开 —— 「镜头台与侧边」不是两个东西，
    # 砍掉「与」会把「镜头台」和「按键边框」都丢了。
    value = re.split(r"[，。；、\n]", value)[-1].strip()
    # 剥掉「…的地毯上的X」这种前置修饰 —— 取**最后**一个物件名词。
    matches = list(_OBJECT_NOUN.finditer(value))
    if matches:
        value = value[matches[-1].start():]
    # 去掉开头的「的」—— 「的深钛灰哑光金属胶囊电暖器」。
    value = value.lstrip("的").strip()
    # 收在「褶痕」「边框」这种**表面/结构**词上 —— 不是产品。
    if _NOT_A_PRODUCT.search(value):
        return ""
    return value.strip()


def subject_from_body(prompt):
    """从**单张**卡的正文里抓主体名。

    「…手机壳成为全画绝对视觉焦点」→ ``手机壳``

    返回 ``(名字, 来源)``；抓不到就是 ``("", "")``。
    """
    if not prompt:
        return "", ""
    body = prompt.split("\n", 1)[1] if "\n" in prompt else prompt
    name, source = _focus_subject(body)
    if name:
        return name, source
    return "", ""


def subject_from_canvas_body(cards):
    """跨**整张画布**统计正文里的产品名词。

    单张卡里可能有「人物」「背景」「桌沿」这些干扰词，但**主体**
    会在每一张卡里都出现 —— 跨卡统计能把它排到前面。

    「手机壳出现 7 次、磨刀器 1 次」→ 手机壳。

    还会做一次**包含关系**筛选：「手机壳」出现 7 次、「手机」出现
    9 次，但「手机」每次都被「手机壳」盖住 —— 真正的主体是那个
    更具体的「手机壳」。

    通用名词（「电暖器」「云台投影仪」这些不在固定词表里的产品）
    靠**覆盖度**来判断：只有出现在**每一张**卡里的那个名词才算
    主体 —— 出现得少的是背景道具。

    返回 ``(名字, 来源)``；抓不到就是 ``("", "")``。
    """
    cards = list(cards or [])
    if not cards:
        return "", ""

    # 名词 → 出现在几张卡里。
    card_counts = {}
    first_position = {}
    for card in cards:
        prompt = str(card.get("prompt") or "")
        body = prompt.split("\n", 1)[1] if "\n" in prompt else prompt
        seen = set()
        for noun, position in _noun_occurrences(body):
            if noun in seen:
                continue
            seen.add(noun)
            card_counts[noun] = card_counts.get(noun, 0) + 1
            first_position.setdefault(noun, position)

    if not card_counts:
        return "", ""

    noun = _dominant_noun(card_counts, first_position)
    if not noun:
        return "", ""

    # 修饰词从**第一张**提到它的卡里取。
    for card in cards:
        prompt = str(card.get("prompt") or "")
        body = prompt.split("\n", 1)[1] if "\n" in prompt else prompt
        for found, position in _noun_occurrences(body):
            if found != noun:
                continue
            modifier = _modifier_before(body, position)
            value = _clean(modifier + noun)
            if value:
                return value, "body-noun"
            break
    return _clean(noun), "body-noun"


def subject_from_universal_noun(cards):
    """靠**覆盖度**找出主体 —— 不依赖固定词表。

    只出现在**每一张**卡里的物件名词就是主体：出现得少的是背景
    道具（「地毯」「边框」），每张都在的才是这批图的主角。

    「胶囊电暖器」出现在 6 张卡里 → 就是它。

    返回 ``(名字, 来源)``；抓不到就是 ``("", "")``。
    """
    cards = list(cards or [])
    if len(cards) < 2:
        return "", ""

    per_card = []
    for card in cards:
        prompt = str(card.get("prompt") or "")
        body = prompt.split("\n", 1)[1] if "\n" in prompt else prompt
        per_card.append({noun for noun, _ in _object_nouns(body)})

    # 每张卡都出现的名词。
    common = set.intersection(*per_card) if per_card else set()
    if not common:
        return "", ""

    # 挑**最短**的那个 —— 「胶囊电暖器」和「电暖器」都在时，
    # 短的那个更可能是产品名本身（长的那个往往带了修饰）。
    noun = sorted(common, key=len)[0]
    return _clean(noun), "universal-noun"


def _dominant_noun(card_counts, first_position):
    """从候选名词里挑出**主体**那个。

    两条规则：

      1. **包含关系** —— 如果 A 是 B 的子串（A=「手机」，B=「手机壳」），
         B 更**具体**。当两者的覆盖差不多时，B 是主体，A 是被它
         盖住的泛称（A 每出现一次，B 大概也在那儿）。
      2. 剩下的候选里，取出现在**最多张卡**里的；一样多时取先出现的。
    """
    candidates = list(card_counts.keys())
    # 被更具体的名词盖住的，淘汰。
    dominated = set()
    for short in candidates:
        for long in candidates:
            if short == long:
                continue
            # 「手机」是「手机壳」的子串 —— 「手机壳」更具体。
            if short in long and card_counts.get(short, 0) <= card_counts.get(long, 0):
                dominated.add(short)
                break
    remaining = [n for n in candidates if n not in dominated]
    if not remaining:
        return ""
    return sorted(remaining,
                  key=lambda n: (-card_counts[n], first_position[n]))[0]


def subject_from_english(prompt):
    """从英文提示词里抓产品名。

    AI 裂变出来的英文提示词没有中文头部。能用的信号是
    ``[图1]`` 后面跟着的那个产品名::

        Place the [图1] caramel-brown lychee-grain tri-fold short wallet …

    → ``wallet``

    返回 ``(名字, 来源)``；抓不到就是 ``("", "")``。
    """
    if not prompt:
        return "", ""
    body = prompt.split("\n", 1)[1] if "\n" in prompt else prompt
    match = _EN_FIGURE_RE.search(body)
    if not match:
        return "", ""
    words = match.group(1).split()
    # 倒着找第一个产品名词 —— 它前面那几个词是颜色/材质修饰
    # （caramel-brown lychee-grain tri-fold short wallet）。
    #
    # 修饰词**不并进名字** —— 「caramel-brown lychee-grain tri-fold
    # short wallet」当画布名太长也太英文；产品名词本身（wallet）已经
    # 足够说明「这批图是给什么做的」。
    for index in range(len(words) - 1, -1, -1):
        word = words[index].strip().lower()
        if word in EN_PRODUCT_NOUNS:
            return word, "english-figure"
    return "", ""


def subject_from_folder(folder_name):
    """项目（文件夹）名 —— 用户自己起的名字，通常就是主体。"""
    name = str(folder_name or "").strip()
    if not name or name in GENERIC_FOLDERS:
        return "", ""
    return name, "folder"


def derive_canvas_name(cards, folder_name=""):
    """给一张画布起名。

    ``cards`` 是一串 ``{"title": ..., "prompt": ...}``。

    返回 ``(名字, 来源)``；全都不成立就是 ``("", "")`` —— 调用方
    据此**保持原名**，不要用别的东西硬凑。
    """
    cards = list(cards or [])
    if not cards:
        return "", ""

    # 1) 「核心总览」卡 —— 它写的就是整张画布的主体。
    for card in cards:
        header = header_of(card)
        if "总览" in header:
            name, source = subject_from_header(header)
            if name:
                return name, source + "/overview"

    # 2) 任一卡的头部冒号。
    for card in cards:
        name, source = subject_from_header(header_of(card))
        if name:
            return name, source

    # 3) 卡片标题的共同前缀。
    name, source = subject_from_titles([c.get("title") for c in cards])
    if name:
        return name, source

    # 4) 项目名 —— 用户**自己**起的名字，比我们猜的准。
    name, source = subject_from_folder(folder_name)
    if name:
        return name, source

    # 5) 正文里的焦点主体（单卡）。
    for card in cards:
        name, source = subject_from_body(card.get("prompt"))
        if name:
            return name, source

    # 6) 跨卡统计的产品名词。
    name, source = subject_from_canvas_body(cards)
    if name:
        return name, source

    # 7) 每张卡都出现的那个名词 —— 不用固定词表也认得出主体。
    name, source = subject_from_universal_noun(cards)
    if name:
        return name, source

    # 8) 英文提示词里 [图1] 后面的产品名。
    for card in cards:
        name, source = subject_from_english(card.get("prompt"))
        if name:
            return name, source

    return "", ""
