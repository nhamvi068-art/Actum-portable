#!/usr/bin/env python3
"""从亚马逊商品页提取主图与 A+ 图。

做法与 LinkFox 一致：**抓详情页 HTML，再从 HTML 里挑出图片 URL**。

页面结构（会变，但锚点稳定）：
  * 主图      ``#landingImage`` 的 ``data-a-dynamic-image``（JSON，键是尺寸）
  * 缩略图集  ``#altImages img`` 的 ``src``
  * A+ 区块   ``#aplus`` / ``#aplus_feature_div`` 里的 ``<img>``

亚马逊的图片 URL 带着裁剪后缀（``._AC_SX679_,CR0,0,QL60_.jpg``），
那是给缩略图用的；把后缀剥掉才是原图。

抓取会被 IP 风控拦下来，所以这里有两条路：
  1. 配置了第三方抓取 API（Rainforest / ScraperAPI 之类）→ 走它；
  2. 否则直抓 amazon.com。
两条都失败时，调用方负责让用户手动上传参考图。
"""

from __future__ import annotations

import json
import os
import re
import tempfile

try:
    import httpx
except ImportError:      # pragma: no cover - httpx 是硬依赖
    httpx = None

try:
    from . import image_http
except ImportError:      # pragma: no cover - loose-script execution
    import image_http


REQUEST_TIMEOUT = 25
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

# 从任意亚马逊链接里抠出 ASIN。
#   /dp/B09X7SHAVER            -> B09X7SHAVER
#   /gp/product/B09X7SHAVER    -> B09X7SHAVER
#   /产品名/dp/B09X7SHAVER/ref= -> B09X7SHAVER
#
# 标准的 ASIN 是 10 位。11 位也要收 —— 有些链接里混进了别的编号，
# 少收一位就整个认不出来了。
_ASIN_RE = re.compile(r"/(?:dp|gp/product|gp/aw/d)/([A-Z0-9]{10,11})(?:[/?]|$)")

# 图片 URL 上的裁剪后缀：``._AC_SX679_,CR0,0,QL60_`` / ``._SL1500_``
#
# URL 的形状是 ``<图id>._<裁剪参数>_.<扩展名>``：``71abc._AC_SX679_.jpg``。
# 后缀从 ``._`` 开始，到**后跟一个句点**的那个下划线为止 ——
# 那个句点是扩展名的点，得留着，所以用前瞻而不是把它吃进匹配里。
#
# 不能用贪婪的 ``[^/]*``：``._AC_SX679_,CR0,0,QL60_.jpg`` 里逗号分隔的
# 那一串不含下划线，贪婪匹配会一路吃到最后一个 ``_``，把扩展名的点
# 一起吃掉，URL 就成了 ``71abcjpg``。
_CROP_SUFFIX_RE = re.compile(r"\._[^/?]*?_(?=\.|$)")

# 只收亚马逊自己的图片 CDN（m.media-amazon.com / images-na.ssl-images-amazon.com）
_IMAGE_HOST_RE = re.compile(
    r"^https?://(?:m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|"
    r"images-eu\.ssl-images-amazon\.com|images-fe\.ssl-images-amazon\.com|"
    r"images-cn.ssl-images-amazon\.com)/",
    re.I,
)


class ExtractError(Exception):
    """提取失败。``reason`` 决定前端给什么提示。"""

    def __init__(self, message, reason="failed"):
        super().__init__(message)
        self.reason = reason          # blocked | not_found | failed


def extract_asin(url):
    """从链接里抠出 ASIN，抠不出就报错。"""
    match = _ASIN_RE.search(str(url or ""))
    if not match:
        raise ExtractError("链接里找不到 ASIN（需要 /dp/XXXXXXXXXX 形式）",
                           reason="not_found")
    return match.group(1)


def normalize_image_url(url):
    """把缩略图 URL 还原成原图 URL，并统一成 https。"""
    text = str(url or "").strip()
    if not text:
        return ""
    if text.startswith("//"):
        text = "https:" + text
    text = _CROP_SUFFIX_RE.sub("", text)
    return text


def _attr(tag_text, name):
    """从一段标签文本里取属性值。

    用**反向引用**配对引号 —— 属性值里可能带着另一种引号。
    ``data-a-dynamic-image='{"1496x1496":"…"}'`` 的值里全是双引号，
    用 ``"([^"]*)"`` 去取会取到半截 JSON。
    """
    match = re.search(r'%s\s*=\s*(["\'])(.*?)\1' % name, tag_text,
                      re.I | re.S)
    return match.group(2) if match else ""


def _block(html, element_id):
    """取出 ``id="element_id"`` 那个元素的内容。

    HTML 是嵌套的，用正则找「从开标签到下一个 ``</div>``」会截断 ——
    所以这里数开合标签，扫到配平为止。
    """
    open_match = re.search(
        r'<(\w+)[^>]*\bid\s*=\s*["\']%s["\'][^>]*>' % re.escape(element_id),
        html, re.I)
    if not open_match:
        return ""
    tag = open_match.group(1).lower()
    start = open_match.end()
    depth = 1
    pattern = re.compile(r'<(/?)%s\b[^>]*?(/?)>' % re.escape(tag), re.I)
    for match in pattern.finditer(html, start):
        if match.group(2):        # 自闭合标签
            continue
        depth += -1 if match.group(1) else 1
        if depth == 0:
            return html[start:match.start()]
    return html[start:]


def parse_product_html(html, asin=""):
    """从详情页 HTML 里挑出图片。

    返回 ``[{url, code, category, label}]``：
      * ``category`` 是 ``主图`` 或 ``A+图``
      * ``code``    是 ``REF_01`` / ``REF_02`` …
    """
    html = str(html or "")
    found = []          # [(url, category)]
    seen = set()

    def add(url, category):
        url = normalize_image_url(url)
        if not url or not _IMAGE_HOST_RE.match(url):
            return
        if url in seen:
            return
        seen.add(url)
        found.append((url, category))

    # ── 1. 主图 ────────────────────────────────────────────────
    # ``data-a-dynamic-image`` 是一段 JSON：
    #   {"1496x1496":"https://…/71abc._AC_SX679_.jpg","large":"…"}
    # 值里的 URL 全是同一个原图的不同裁剪，取第一个即可。
    #
    # 属性顺序不固定 —— ``id`` 可能在 ``data-a-dynamic-image`` 之前，
    # 也可能在之后。所以两种顺序都试。
    #
    # 属性值里全是双引号（它是一段 JSON），所以用反向引用配对引号 ——
    # 否则 ``[^"']+`` 会在第一个双引号处停下，只取到半截 JSON。
    dynamic = re.search(
        r'<img[^>]*\bid\s*=\s*["\']landingImage["\'][^>]*?'
        r'data-a-dynamic-image\s*=\s*(["\'])(.*?)\1', html, re.S | re.I)
    if not dynamic:
        dynamic = re.search(
            r'<img[^>]*data-a-dynamic-image\s*=\s*(["\'])(.*?)\1[^>]*?'
            r'\bid\s*=\s*["\']landingImage["\']', html, re.S | re.I)
    if dynamic:
        raw = dynamic.group(2).replace("&quot;", '"')
        try:
            mapping = json.loads(raw)
        except ValueError:
            mapping = None
        if isinstance(mapping, dict):
            for value in mapping.values():
                if isinstance(value, str):
                    add(value, "主图")

    # 没有 JSON 属性时退回 ``src``。
    for tag in re.findall(r'<img[^>]+id="(?:landingImage|imgBlkFront|'
                          r'ebooksImgBlkFront)"[^>]*>', html, re.S):
        add(_attr(tag, "src"), "主图")

    # ── 2. 缩略图集（也是主图区的一部分）────────────────────────
    alt_block = _block(html, "altImages")
    if alt_block:
        for tag in re.findall(r'<img[^>]*>', alt_block, re.S):
            add(_attr(tag, "src"), "主图")

    # ── 3. A+ 区块 ──────────────────────────────────────────────
    #
    # A+ 区块的容器 id 亚马逊换过好几版：
    #   * ``aplus_feature_div`` —— 经典版 A+ 模块；
    #   * ``aplus``             —— 旧版；
    #   * ``aplusBrandStory_feature_div`` —— 品牌故事模块（也是 A+）；
    #   * ``aplus3p_feature_div`` / ``aplus2_feature_div`` —— 新版。
    #
    # 全部试一遍 —— 第一个有图的赢。少了任何一个，用户点「A+ 提取」
    # 就会得到「这个商品页没有 A+ 版式图」，而图其实就在页面上。
    for element_id in ("aplus_feature_div", "aplus",
                       "aplusBrandStory_feature_div",
                       "aplus2_feature_div", "aplus3p_feature_div",
                       "aplus3_feature_div"):
        block = _block(html, element_id)
        if not block:
            continue
        before = len(found)
        for tag in re.findall(r'<img[^>]*>', block, re.S):
            # A+ 的图常把真地址放在 ``data-src`` / ``data-orig-src`` 上，
            # ``src`` 是懒加载占位（1x1 灰块）。
            url = (_attr(tag, "data-orig-src")
                   or _attr(tag, "data-src")
                   or _attr(tag, "src"))
            add(url, "A+图")
        # 这个容器里确实有图才停 —— 空容器（页面里只是个空壳，
        # 内容靠 JS 懒加载）不算。
        if len(found) > before:
            break

    # 兜底：A+ 有时不是 ``<img>``，而是一整块背景图
    # (``background-image:url(...)``)。经典版 A+ 就是这么画的 ——
    # 一张长图被切成几段，每段是一个 div 的背景。
    if not any(item[1] == "A+图" for item in found):
        for element_id in ("aplus_feature_div", "aplus",
                           "aplusBrandStory_feature_div"):
            block = _block(html, element_id)
            if not block:
                continue
            for url in re.findall(
                    r'background(?:-image)?\s*:\s*url\(["\']?(https?://[^"\')]+)',
                    block, re.I):
                add(url, "A+图")
            if any(item[1] == "A+图" for item in found):
                break

    # ── 4. 编号 ────────────────────────────────────────────────
    images = []
    main_index = 0
    aplus_index = 0
    for url, category in found:
        if category == "主图":
            main_index += 1
            code = "REF_%02d" % main_index
            label = "主图 %d" % main_index
        else:
            aplus_index += 1
            code = "REF_%02d" % (main_index + aplus_index)
            label = "A+图 %d" % aplus_index
        images.append({"url": url, "code": code,
                       "category": category, "label": label})
    return images


def fetch_product_page(url, scrape_api_url="", scrape_api_key=""):
    """取回商品页 HTML。

    两条路：
      1. 配置了第三方抓取 API（Rainforest / ScraperAPI 之类）→ 走它；
      2. 否则直抓 amazon.com。
    """
    if httpx is None:
        raise ExtractError("缺少 httpx 依赖，无法抓取", reason="failed")

    if scrape_api_url and scrape_api_key:
        endpoint = "%s?url=%s" % (scrape_api_url, url)
        try:
            with image_http.build_client(
                    timeout=REQUEST_TIMEOUT, base_url=endpoint) as client:
                response = client.get(
                    endpoint,
                    headers={"Authorization": "Bearer " + scrape_api_key})
            if response.status_code >= 400:
                raise ExtractError("第三方抓取服务返回 %d" % response.status_code,
                                   reason="failed")
            payload = response.json()
            html = payload.get("content") or payload.get("html") or ""
            if not html:
                raise ExtractError("第三方抓取服务没有返回页面内容",
                                   reason="failed")
            return html
        except ExtractError:
            raise
        except Exception as exc:
            raise ExtractError("第三方抓取失败：%s" % exc, reason="failed")

    try:
        with image_http.build_client(
                timeout=REQUEST_TIMEOUT, base_url=url) as client:
            response = client.get(url, headers=HEADERS)
    except Exception as exc:
        raise ExtractError("访问亚马逊失败：%s" % exc, reason="failed")

    if response.status_code == 404:
        raise ExtractError("商品页不存在（404）", reason="not_found")
    if response.status_code in (403, 429) \
            or "captcha" in (response.text or "").lower():
        raise ExtractError(
            "亚马逊拦截了这次访问（IP 风控 / 验证码）。"
            "可以改用手动上传参考图，或在设置里配置第三方抓取服务。",
            reason="blocked")
    if response.status_code >= 400:
        raise ExtractError("亚马逊返回 %d" % response.status_code,
                           reason="failed")
    return response.text


def download_images(images, max_count=12):
    """把图片下载到临时目录，返回 ``[(url, 本地路径)]``。"""
    if httpx is None:
        raise ExtractError("缺少 httpx 依赖，无法下载图片", reason="failed")
    out = []
    tmpdir = tempfile.mkdtemp(prefix="magpie-amazon-")
    for index, item in enumerate(images[:max_count]):
        url = item["url"]
        suffix = os.path.splitext(url.split("?")[0])[1].lower() or ".jpg"
        if suffix not in (".jpg", ".jpeg", ".png", ".webp", ".gif"):
            suffix = ".jpg"
        try:
            with image_http.build_client(
                    timeout=REQUEST_TIMEOUT, base_url=url) as client:
                response = client.get(url, headers=HEADERS)
            if response.status_code >= 400:
                continue
            path = os.path.join(tmpdir, "amz-%02d%s" % (index, suffix))
            with open(path, "wb") as fh:
                fh.write(response.content)
            out.append((url, path))
        except Exception:
            continue
    return out


def import_into_library(db, asin, images, folder_id=None, create_folder=True):
    """把图片导进图库，返回带图库 id 的清单。

    导进图库是必须的 —— 生图任务的参考图走的是 **图库 id**
    （``params.refs = [{"kind": "id", "value": 12}]``），不是远程 URL。

    ``create_folder``：
      * ``True``（默认）—— 没指定项目就建一个「Amazon · ASIN」
        文件夹。这是老行为，保留给不认识新参数的调用方。
      * ``False`` —— 没指定项目就**不建文件夹**，图落进未分类库。
        批量生图那条链路用这个：用户要的是图进他选中的项目，
        不是每次提取都多一个文件夹。
    """
    target_folder = folder_id
    if target_folder is None and create_folder:
        # 建一个「Amazon · ASIN」文件夹；已存在就复用。
        existing = db.conn.execute(
            "SELECT id FROM folders WHERE name=?", ("Amazon · %s" % asin,)
        ).fetchone()
        if existing:
            target_folder = existing[0]
        else:
            target_folder = db.create_folder("Amazon · %s" % asin)

    downloaded = download_images(images)
    imported = []
    for item in images:
        match = next((p for (u, p) in downloaded if u == item["url"]), None)
        if not match:
            continue
        try:
            image_id = db.import_image(match, folder_id=target_folder,
                                       mode="managed")
        except Exception:
            image_id = None
        if not image_id:
            continue
        row = db.get_image(image_id) or {}
        imported.append({
            "id": image_id,
            "code": item["code"],
            "category": item["category"],
            "label": item["label"],
            "filename": row.get("filename") or "",
            "width": int(row.get("width") or 0),
            "height": int(row.get("height") or 0),
            "url": "/api/thumb/%d" % image_id,
            # A+ 的分组信息 —— 前端据此把横幅接成一条长版式。
            # 缺了它们，A+ 图就只是一排互不相干的缩略图。
            "group": item.get("group"),
            "isLastInGroup": bool(item.get("isLastInGroup")),
            "isAplus": bool(item.get("isAplus")),
        })
    return {"asin": asin, "folderId": target_folder, "images": imported}
