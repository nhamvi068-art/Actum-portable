#!/usr/bin/env python3
"""批量生图的「listing 链接提取」入口 —— 放在图库助手里。

这个模块是**批量生图提取作业**的服务端实现。它做的事：

    贴一个亚马逊 listing 链接 → 选「主图」/「A+」→ 提取 → 图库助手
    的面板里按长图版式排下来。

两段式：暂存 → 入库
--------------------
提取出来的图**不会立刻进图库**。它们先被暂存在作业自己的临时目录里，
用户在图库助手里**看得见、能逐张删**；确认了才调 commit 端点真正入库。

为什么不是「下载完直接入库」：
    抓回来的图十有八九有用户不想要的 —— 主图里混着白底小图，A+ 里混着
    版权角标。以前图一抓回来就进了图库，用户要删就得去图库里删，还得
    手动把别的图从画布参考池里撤出来。分两段之后，用户在**提取现场**
    就能挑，挑完再入库 —— 进来的每张都是他挑过的。

为什么不用改作业状态机：作业的状态是给前端看进度的（queued/running/
done），「暂存」不是进度阶段而是**阶段之间**的状态。所以加了一个
``staged`` 标志位：``status == 'done'`` 且 ``staged == True`` 表示
「图下好了，摆在暂存区，等用户确认」。

为什么单独一个模块：
    * 提取是**慢操作**（抓页面 + 下载十几张图），不能占着 HTTP 请求不放
    —— 所以做成后台作业 + 轮询进度，跟 ``gallery.py`` 里那套
    ``/api/upload-files`` 的导入作业是同一个形状；
  * 「只提取主图」/「只提取 A+」是**服务端的选择**。前端只是把用户选
    的那一种传下去，图从哪来、怎么编号、要不要拼接，全在服务端决定 ——
    两边各决定一半的话迟早对不上。

A+ 图的排布
-----------

亚马逊的 A+ 模块本身是**一组横幅长图**，用户在页面上看到的是从上到下
连成一条的版式。前端把它们竖着排下来，只是把「一条版式」还原成它本来的
样子 —— 每一段仍然单独入库、单独有 id（生图任务要的是图库 id），但它们
在面板上是**一组**，不是一排互不相干的缩略图。

服务端返回的每一张 A+ 图都带 ``group``（组号）和 ``isLastInGroup``
（是不是这一组的最后一张）。前端据此把它们接成一条。
"""

from __future__ import annotations

import hashlib
import os
import shutil
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor


# 一次提取最多抓多少张图。主图 + A+ 图一起算。
MAX_IMAGES = 24

# 后台作业的存放时间（秒）。超过就清掉 —— 作业只活到用户看完结果。
JOB_RETENTION_SECONDS = 1800

# 提取方式。
MODE_MAIN = "main"      # 只提取主图
MODE_APLUS = "aplus"    # 只提取 A+ 图

_JOBS = {}
_JOBS_LOCK = threading.Lock()
_EXECUTOR = ThreadPoolExecutor(max_workers=2)


class ExtractJobError(Exception):
    """提取作业失败 —— ``reason`` 决定前端给什么提示。"""

    def __init__(self, message, reason="failed"):
        super().__init__(message)
        self.reason = reason          # blocked | not_found | failed


def _now():
    return time.time()


def _log_failure(message):
    """Report a failure that the caller could not act on itself."""
    try:
        print(f"  [Magpie] {message}")
    except Exception:  # pragma: no cover - a broken console
        pass


def _staged_token(path, ordinal):
    """一张暂存图的**稳定代号**。

    它跟着**这张图**走，不跟着它在清单里的位置走 —— 这是关键。

    预览地址是浏览器按 URL 缓存的。删掉清单里的一张之后，后面几张的
    序号会往前挪；如果预览地址只带序号，那几张的 URL 跟删除前一模
    一样（``/preview/0`` 还是 ``/preview/0``），指向的却是另一个文件。
    浏览器于是拿旧缓存把**已经被删掉的那张**继续显示出来 —— 用户
    点要删的那张，它还在，反而是最后一张消失了。

    代号带进 URL 之后，URL 就跟图一一对应了：删掉别的图，URL 不变
    （图没变）；这张图被删了，它的 URL 也跟着作废。

    代号 = **内容哈希 + 原始序号**：

    * 内容哈希保证「同一张图永远是同一个代号」，不随位置变；
    * 原始序号保证**不会撞车** —— 同一个 listing 里经常有两张一模
      一样的图（白底主图 + 缩略主图），光靠哈希它们会共用一个代号，
      前端的 ``:key`` 就撞了。
    """
    try:
        with open(path, "rb") as fh:
            digest = hashlib.md5(fh.read()).hexdigest()
    except OSError:
        # 读不到文件（还没写完 / 已经没了）—— 退回文件名当代号。
        digest = os.path.basename(path or "")
    return "%s-%d" % (digest[:12], ordinal)


def _prune_jobs():
    """把过期的作业从内存里清掉。

    顺带把它们的临时目录删掉 —— 暂存区的文件是**真文件**，光把
    作业从内存里删掉的话，那些文件会一直躺在临时目录里没人管。
    """
    cutoff = _now() - JOB_RETENTION_SECONDS
    with _JOBS_LOCK:
        stale = [job_id for job_id, job in _JOBS.items()
                 if (job.get("finishedAt") or job.get("createdAt", 0)) < cutoff]
        expired = [_JOBS.pop(job_id) for job_id in stale if job_id in _JOBS]
    for job in expired:
        tmpdir = job.get("tmpdir")
        if tmpdir:
            shutil.rmtree(tmpdir, ignore_errors=True)


def _public_job(job):
    """给前端看的作业状态 —— 不带内部的临时路径。

    ``staged`` 告诉前端「这些图摆在暂存区，等你确认」—— 前端据此
    显示「待确认」状态和「确认入库」按钮，而不是当成已经入库了。
    """
    committed = bool(job.get("committed"))
    if committed:
        images = job.get("images") or []
    elif job.get("staged"):
        # 还没入库 —— 给前端看的是**暂存区**的图（预览地址，不是图库 id）。
        images = _staged_images(job)
    else:
        images = job.get("images") or []
    return {
        "id": job.get("id"),
        "status": job.get("status"),          # queued|running|done|error
        "staged": bool(job.get("staged")),
        "committed": committed,
        "mode": job.get("mode"),
        "asin": job.get("asin"),
        "folderId": job.get("folderId"),
        "total": job.get("total", 0),
        "processed": job.get("processed", 0),
        "images": images,
        "error": job.get("error"),
        "reason": job.get("reason"),
        # The codes of the pictures that could not be downloaded or
        # imported. The frontend shows them instead of pretending the
        # batch was complete.
        "failedCodes": job.get("failedCodes") or [],
        "failedCount": len(job.get("failedCodes") or []),
    }


def _staged_images(job):
    """暂存区的图 —— 给前端看的形状。

    暂存的图**还没有图库 id**（还没入库），所以缩略图地址指向本模块的
    预览端点：``/api/batch/extract/{job_id}/preview/{index}``。

    ``index`` 是**它自己在暂存清单里的位置** —— 用户删掉一张之后，
    后面几张的序号会往前挪。预览端点按序号找文件，所以序号和清单
    必须始终对得上（删一张就得同步重排清单）。

    ── 为什么 URL 里还要带一个「代号」 ────────────────────────────

    预览地址**光靠序号是不够的**。

    删掉第 0 张之后，后面几张的序号往前挪，但它们的 URL（``/preview/0``、
    ``/preview/1``）跟删除**前一模一样** —— 指向的却是**另一个文件**。
    浏览器是按 URL 缓存的：URL 没变，它就认为图没变，把缓存里那张
    （已经被删掉的那张）继续显示出来。

    结果就是用户看到的怪事：**点了要删的那张，它还在；反而是最后一张
    消失了** —— 因为只有末尾那个 DOM 真的被移除了。

    所以 URL 里得带一个**跟着这张图走、不随位置变**的标识。这里用的是
    暂存项自己的 ``token``（下载时按文件内容算出来的），它跟这张图
    一一绑定：删掉别的图，它不变；这张图本身被删了，它也就没意义了。

    预览端点同时接受两种写法（序号或代号），两种都能用。
    """
    job_id = job.get("id")
    result = []
    for index, item in enumerate(job.get("stagedImages") or []):
        # 代号跟着**这张图**走，不跟着位置走。
        token = item.get("token") or ""
        result.append({
            "index": index,
            # 稳定的代号 —— 前端拿它当 ``:key``，删别的图时 DOM 不会错位。
            "token": token,
            "code": item.get("code") or "",
            "category": item.get("category") or "",
            "label": item.get("label") or "",
            # URL 里带上代号 —— 浏览器不会再拿旧缓存糊弄我们。
            "url": "/api/batch/extract/%s/preview/%s" % (
                job_id, token or index),
            "isAplus": bool(item.get("isAplus")),
            "group": item.get("group"),
            "isLastInGroup": bool(item.get("isLastInGroup")),
        })
    return result


def _update(job_id, **changes):
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
        if job:
            job.update(changes)


# ── 选图 ────────────────────────────────────────────────────────────────


def select_images(images, mode):
    """按提取方式挑图。

    ``images`` 是解析器给的完整清单（主图在前，A+ 图在后）。

    * ``main``  → 只要主图；
    * ``aplus`` → 只要 A+ 图。

    挑不出图时抛 ``ExtractJobError`` —— 宁可明确报「这个页面没有 A+ 图」，
    也不要静悄悄地给一个空列表让用户面对一个空的进度条。
    """
    images = list(images or [])
    if mode == MODE_MAIN:
        picked = [item for item in images if item.get("category") == "主图"]
    elif mode == MODE_APLUS:
        picked = [item for item in images if item.get("category") == "A+图"]
    else:
        raise ExtractJobError(
            "提取方式只能是「主图」或「A+」", reason="not_found")

    if not picked:
        if mode == MODE_APLUS:
            raise ExtractJobError(
                "这个商品页没有 A+ 版式图（很多小卖家商品没有）",
                reason="not_found")
        raise ExtractJobError("这个商品页没有找到主图", reason="not_found")
    return picked


def _number_codes(picked, images):
    """给挑出来的图重新编号。

    编号是 ``REF_01``、``REF_02``…… 连续排下去。

    为什么不用解析器给的编号：那个编号是按**全部**图片排的。用户选
    「只提取 A+」时，主图没被提取，编号却从 ``REF_03`` 开始 —— 提示词里
    的「[图3]」跟面板上第一张图对不上。重新连续编号，编号跟面板上的
    位置永远一致。
    """
    result = []
    for index, item in enumerate(picked):
        entry = dict(item)
        entry["code"] = "REF_%02d" % (index + 1)
        result.append(entry)
    return result


def _group_aplus(images):
    """给 A+ 图分组。

    亚马逊的 A+ 模块本身是**一张长图被切成若干段**（每一段是独立的
    ``<img>``）。用户在页面上看到的是一条从上到下的完整版式。

    每一段单独入库（生图任务要的是图库 id），但它们得**排在一起** ——
    所以给每张标上组号 ``1``，最后一张标 ``isLastInGroup``，前端据此
    把它们接成一条。

    选图阶段已经按类别过滤过了（``select_images``），所以到这里的
    清单要么全是主图，要么全是 A+ 图 —— 一次提取里不会混着两个类别。
    """
    aplus = [item for item in images if item.get("category") == "A+图"]
    for item in images:
        is_aplus = item.get("category") == "A+图"
        item["isAplus"] = is_aplus
        item["group"] = 1 if is_aplus else None
        item["isLastInGroup"] = False
    if aplus:
        # 最后一张是这条长版式的收尾 —— 前端在这里断一刀，
        # 免得两个模块的横幅黏在一起。
        aplus[-1]["isLastInGroup"] = True
    return images


# ── 作业主体 ────────────────────────────────────────────────────────────


def _run_job(job_id, url, mode, folder_id, scrape_url, scrape_key):
    """后台线程里跑的那一段。

    抓页面 → 选图 → 下载 → **暂存**。每下载一张就把进度报上去，
    前端的进度条就是靠这个数字走的。

    注意这里**不入库** —— 图留在作业的临时目录里，等用户确认了才
    走 commit。作业结束的时候临时目录**不能删**：那些文件就是暂存
    区本身，删了用户就没东西可确认了。
    """
    from . import amazon_extract

    job = None
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
    if job is None:
        return

    _update(job_id, status="running", startedAt=_now())

    tmpdir = tempfile.mkdtemp(prefix="magpie-amazon-")
    try:
        asin = amazon_extract.extract_asin(url)
        _update(job_id, asin=asin)

        html = amazon_extract.fetch_product_page(
            url, scrape_api_url=scrape_url, scrape_api_key=scrape_key)
        all_images = amazon_extract.parse_product_html(html, asin)
        if not all_images:
            raise ExtractJobError(
                "这个页面里没有找到商品图（可能不是商品详情页）",
                reason="not_found")

        picked = select_images(all_images, mode)
        picked = _number_codes(picked, all_images)
        picked = _group_aplus(picked)
        picked = picked[:MAX_IMAGES]

        _update(job_id, total=len(picked))

        # 下载 —— 一张一张来，进度才动得了。
        downloaded = []
        download_failures = []
        for index, item in enumerate(picked):
            path = _download_one(amazon_extract, item["url"], tmpdir, index)
            if path:
                downloaded.append((item, path))
            else:
                # The failure is counted — the old code dropped the
                # picture silently, so the progress bar said 12/12 while
                # only 9 pictures had actually been downloaded.
                download_failures.append(item.get("code") or "")
            _update(job_id, processed=index + 1)

        if not downloaded:
            raise ExtractJobError(
                "图片下载失败了 —— 可能是亚马逊拦了这次访问。"
                "可以改用手动上传，或在设置里配置第三方抓取服务。",
                reason="blocked")

        # 暂存 —— 只登记，不入库。
        #
        # 每张图记下它在临时目录里的位置和它的元数据。用户确认之前，
        # 这些文件哪儿也不去。
        #
        # ``token`` 是这张图的**稳定代号** —— 它跟着图走，不跟着位置走。
        # 预览 URL 里要带上它（见 ``_staged_images`` 的说明）：光靠序号
        # 的话，删掉一张之后后面几张的 URL 不变，浏览器就会拿旧缓存把
        # 已经删掉的那张继续显示出来。
        staged = []
        for ordinal, (item, path) in enumerate(downloaded):
            staged.append({
                "path": path,
                "token": _staged_token(path, ordinal),
                "code": item["code"],
                "category": item["category"],
                "label": item["label"],
                "isAplus": bool(item.get("isAplus")),
                "group": item.get("group"),
                "isLastInGroup": bool(item.get("isLastInGroup")),
            })

        # 目标文件夹现在只**记着**，不入库 —— 真入库时才用得上。
        target_folder = _resolve_folder(folder_id, asin)

        _update(job_id, status="done", finishedAt=_now(), staged=True,
                tmpdir=tmpdir, stagedImages=staged,
                folderId=target_folder, images=[],
                processed=len(picked),
                failedCodes=download_failures)
    except ExtractJobError as exc:
        _update(job_id, status="error", finishedAt=_now(),
                error=str(exc), reason=exc.reason)
        shutil.rmtree(tmpdir, ignore_errors=True)
    except amazon_extract.ExtractError as exc:
        # 亚马逊解析器抛的是它自己的异常类型 —— 跟我们的作业异常分开
        # 定义，只是理由（reason）是一套的。
        _update(job_id, status="error", finishedAt=_now(),
                error=str(exc), reason=exc.reason)
        shutil.rmtree(tmpdir, ignore_errors=True)
    except Exception as exc:        # noqa: BLE001 - 作业不能因为意外崩掉
        _update(job_id, status="error", finishedAt=_now(),
                error="提取失败：%s" % exc, reason="failed")
        shutil.rmtree(tmpdir, ignore_errors=True)


def _download_one(amazon_extract, url, tmpdir, index):
    """下载一张图。失败返回 ``None`` —— 一张图挂掉不该让整批失败。"""
    if amazon_extract.httpx is None:
        return None
    suffix = os.path.splitext(url.split("?")[0])[1].lower() or ".jpg"
    if suffix not in (".jpg", ".jpeg", ".png", ".webp", ".gif"):
        suffix = ".jpg"
    path = os.path.join(tmpdir, "amz-%03d%s" % (index, suffix))
    try:
        with amazon_extract.image_http.build_client(
                timeout=amazon_extract.REQUEST_TIMEOUT,
                base_url=url) as client:
            response = client.get(url, headers=amazon_extract.HEADERS)
        if response.status_code >= 400:
            return None
        with open(path, "wb") as fh:
            fh.write(response.content)
        return path
    except Exception:
        return None


def _resolve_folder(folder_id, asin):
    """提取的图落在哪个文件夹。

    **用户指定了项目就用那个项目** —— 用户在图库里选中了项目 A，
    提取出来的图就该就近归位到 A，不该另起炉灶。

    什么都没指定就**不建文件夹** —— 图落进未分类库（「所有图片」
    里的散图）。

    为什么不再自动建一个「Amazon · <ASIN>」文件夹：

      * 用户要的是「图进我选中的那个项目」，而不是「每次提取都
        多一个文件夹」；
      * 自动建文件夹会让图库里堆出一堆用户没要求过的项目，
        而且**同一个商品抓两次就会多一个**（早期版本还得靠名字
        去重，很脆）。

    ``asin`` 这个参数留着是为了兼容调用方 —— 它已经用不上了。
    """
    return folder_id


# 这两个由 ``gallery.py`` 注入 —— 模块之间不直接依赖，避免循环导入。
_DB_GETTER = None


def set_db_getter(getter):
    """告诉本模块怎么拿到图库（由 ``gallery.py`` 在启动时调用）。"""
    global _DB_GETTER
    _DB_GETTER = getter


def _get_db():
    if _DB_GETTER is None:
        raise ExtractJobError("图库还没准备好", reason="failed")
    return _DB_GETTER()


def _import_one(path, folder_id):
    """把一张图导进图库，返回图库 id。"""
    db = _get_db()
    image_id = db.import_image(path, folder_id=folder_id, mode="managed")
    return image_id


def _get_image_row(image_id):
    db = _get_db()
    try:
        return db.get_image(image_id) or {}
    except Exception:
        return {}


# ── 对外接口 ────────────────────────────────────────────────────────────


def start_extract(url, mode=MODE_MAIN, folder_id=None):
    """开一个提取作业，返回 ``(job_id, public_job)``。

    作业在后台线程里跑 —— 抓页面加下载十几张图要好几秒，不能占着
    HTTP 请求。前端拿着 ``job_id`` 去轮询进度。
    """
    url = str(url or "").strip()
    if not url:
        raise ExtractJobError("先把 listing 链接贴进来", reason="not_found")
    if mode not in (MODE_MAIN, MODE_APLUS):
        raise ExtractJobError(
            "提取方式只能是「主图」或「A+」", reason="not_found")

    _prune_jobs()
    job_id = uuid.uuid4().hex
    job = {
        "id": job_id,
        "status": "queued",
        "mode": mode,
        "url": url,
        "folderId": folder_id,
        "asin": None,
        "total": 0,
        "processed": 0,
        "images": [],
        "error": None,
        "reason": None,
        "createdAt": _now(),
        "startedAt": None,
        "finishedAt": None,
    }
    with _JOBS_LOCK:
        _JOBS[job_id] = job

    db = _get_db()
    scrape_url = db.get_setting("amazon_scrape_api_url", "") or ""
    scrape_key = db.get_setting("amazon_scrape_api_key", "") or ""
    _EXECUTOR.submit(_run_job, job_id, url, mode, folder_id,
                      scrape_url, scrape_key)
    return job_id, _public_job(job)


def get_job(job_id):
    """取一个作业的状态。"""
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
    if job is None:
        return None
    return _public_job(job)


# ── 暂存区操作 ────────────────────────────────────────────────────────────
#
# 提取完的图摆在作业自己的临时目录里，等用户确认。三种结局：
#
#   commit   —— 入库（图变成图库 id，能进画布参考池了）
#   remove   —— 删掉某一张（还没入库，删了就是真删）
#   discard  —— 整个作业作废，临时目录删掉


def _get_job_or_raise(job_id):
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
    if job is None:
        raise ExtractJobError("提取作业不存在或已过期", reason="not_found")
    return job


def get_staged_path(job_id, index):
    """取暂存区里第 ``index`` 张图的**绝对路径**。

    预览端点用它把文件送回浏览器。索引越界或者文件不在了就返回
    ``None`` —— 调用方回 404。
    """
    job = _get_job_or_raise(job_id)
    staged = job.get("stagedImages") or []
    if index < 0 or index >= len(staged):
        return None
    path = staged[index].get("path")
    if not path or not os.path.isfile(path):
        return None
    return path


def get_staged_path_by_token(job_id, token):
    """按**代号**取暂存区里那张图的绝对路径。

    代号跟着图走，不跟着位置走 —— 所以删掉清单里的一张之后，用户
    手里的旧地址仍然指向它原来那张图，不会张冠李戴。

    找不到（这张图已经被删了 / 代号不对）就返回 ``None``。
    """
    job = _get_job_or_raise(job_id)
    for item in job.get("stagedImages") or []:
        if item.get("token") == token:
            path = item.get("path")
            if path and os.path.isfile(path):
                return path
            return None
    return None


def remove_staged(job_id, index):
    """删掉暂存区里的一张图。返回剩下的张数。

    用户在图库助手里逐张删 —— 删了的就是不要了。还没入库，所以删了
    是**真删**（文件直接从磁盘上删掉），不用去图库里撤。

    删完之后清单要重排 —— 预览地址是按序号给的，序号必须跟清单始终
    对得上。
    """
    job = _get_job_or_raise(job_id)
    staged = list(job.get("stagedImages") or [])
    if index < 0 or index >= len(staged):
        raise ExtractJobError("这张图不在暂存区里", reason="not_found")
    item = staged.pop(index)
    path = item.get("path")
    if path:
        try:
            os.remove(path)
        except OSError:
            pass
    _update(job_id, stagedImages=staged)
    return len(staged)


def remove_staged_by_token(job_id, token):
    """按**代号**删掉暂存区里的一张图。返回剩下的张数。

    The token is the identity of the picture, the index only says
    *where* it currently is in the list. The panel used to send the
    index — and the index moves as soon as another picture is removed,
    so a double click (or a stale tab) deleted the **wrong** picture.

    The token lookup is the one that cannot go wrong, so the index form
    is kept only as a fallback for a caller that has nothing else.
    """
    job = _get_job_or_raise(job_id)
    staged = list(job.get("stagedImages") or [])
    target = None
    for position, item in enumerate(staged):
        if item.get("token") == token:
            target = position
            break
    if target is None:
        raise ExtractJobError("这张图不在暂存区里", reason="not_found")
    item = staged.pop(target)
    path = item.get("path")
    if path:
        try:
            os.remove(path)
        except OSError:
            pass
    _update(job_id, stagedImages=staged)
    return len(staged)


def commit_staged(job_id, folder_id=None):
    """把暂存区的图**真正入库**。返回入库后的图清单。

    **逐张校验**：一张图导入失败（文件坏了、磁盘满了）不该让另外十几张
    也进不来。失败的那张跳过，其余照常 —— 返回的清单里只有真正入库
    成功的那些。

    入库完就把临时目录删掉 —— 那些文件已经被图库接管了（``mode="managed"``
    是把文件**搬**进图库目录的，不是复制），留着只是垃圾。

    The "already committed" check and the flag that is set at the end
    are **one** critical section. The old code checked the flag, did
    the whole import, and only then set it — so two concurrent calls
    both saw "not committed yet" and both imported the same pictures.
    """
    # The claim is taken **before** the import: the flag is set
    # immediately, so a second call sees it and returns the result of
    # the first one. A failure releases the claim again, so the user
    # can retry.
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
        if job is None:
            raise ExtractJobError("提取作业不存在或已过期", reason="not_found")
        if job.get("committed"):
            # 已经入过库了 —— 直接把上次的清单给他，别导两遍。
            return job.get("images") or []
        if job.get("committing"):
            # 另一个请求正在入库 —— 等它把结果写进来。
            for _ in range(200):
                time.sleep(0.05)
                current = _JOBS.get(job_id) or {}
                if current.get("committed"):
                    return current.get("images") or []
                if not current.get("committing"):
                    break
            raise ExtractJobError("入库正在进行中，请稍候", reason="failed")
        job["committing"] = True
        staged = list(job.get("stagedImages") or [])

    if not staged:
        # 「没有可入库的图」是 400（请求本身不对），不是 404（作业不存在）。
        with _JOBS_LOCK:
            job = _JOBS.get(job_id)
            if job:
                job["committing"] = False
        raise ExtractJobError("没有待入库的图片", reason="empty")

    # 目标项目 —— 三级优先，谁先有值用谁：
    #
    #   1. **这次入库请求指定的** —— 用户在「确认入库」那一刻
    #      所在的图库项目；
    #   2. **提取时记下的** —— 提取那一刻用户所在的项目；
    #   3. 都没有 → ``None`` → 图落进未分类库（「所有图片」里的散图）。
    #
    # 注意第 3 条：**不再自动建「Amazon · ASIN」文件夹** —— 那会让
    # 图库里堆出一堆用户没要求过的项目。
    target_folder = folder_id
    if target_folder is None:
        target_folder = job.get("folderId")

    imported = []
    failed = []
    for item in staged:
        path = item.get("path")
        image_id = None
        if path and os.path.isfile(path):
            try:
                image_id = _import_one(path, target_folder)
            except Exception as exc:
                # The reason is kept — a silent failure looked like a
                # successful import that simply produced no picture, and
                # the progress bar showed 12/12 while nothing had been
                # imported.
                image_id = None
                _log_failure("导入失败：%s（%s）" % (path, exc))
        if not image_id:
            failed.append(item.get("code") or "")
            continue
        row = _get_image_row(image_id)
        imported.append({
            "id": image_id,
            "code": item.get("code") or "",
            "category": item.get("category") or "",
            "label": item.get("label") or "",
            "filename": row.get("filename") or "",
            "width": int(row.get("width") or 0),
            "height": int(row.get("height") or 0),
            "url": "/api/thumb/%d" % image_id,
            # A+ 的分组信息 —— 前端据此把横幅接成一条长版式。
            "group": item.get("group"),
            "isLastInGroup": bool(item.get("isLastInGroup")),
            "isAplus": bool(item.get("isAplus")),
        })

    _update(job_id, committed=True, staged=False, images=imported,
            folderId=target_folder, failedCodes=failed)

    # The claim is released — the import is done.
    with _JOBS_LOCK:
        current = _JOBS.get(job_id)
        if current:
            current["committing"] = False

    # 临时目录用完了 —— 删掉。
    #
    # The directory is removed **after** the import, not before: the
    # import reads the files out of it. Removing it first made every
    # import fail with "the file is gone".
    tmpdir = job.get("tmpdir")
    if tmpdir:
        shutil.rmtree(tmpdir, ignore_errors=True)
        _update(job_id, tmpdir=None)

    return imported


def discard_staged(job_id):
    """整个作业作废 —— 删掉临时目录，暂存区清空。

    用户改主意了，不要这批图。还没入库，所以没什么要撤销的 ——
    只要把文件删掉。
    """
    job = _get_job_or_raise(job_id)
    tmpdir = job.get("tmpdir")
    if tmpdir:
        shutil.rmtree(tmpdir, ignore_errors=True)
    _update(job_id, tmpdir=None, stagedImages=[], staged=False,
            status="discarded", finishedAt=_now())
    return True
