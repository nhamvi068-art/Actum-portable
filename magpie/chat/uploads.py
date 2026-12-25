"""会话附件上传。

对话里上传的图片**不进图库** —— 它们只是这一轮对话的上下文素材，
存到 ``{library}/chat-uploads/`` 下面，与 ``images`` 表无关。

安全上做了两件事：

* token 用 uuid4，文件名由服务端生成，不采信用户提供的文件名；
* 回显时校验 token 格式并拼出完整路径，杜绝目录穿越。
"""

from __future__ import annotations

import mimetypes
import os
import re
import uuid


# 单张图片 10MB、单次 8 张 —— 与多 agent 对话面板的常用限制一致。
MAX_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_FILES_PER_REQUEST = 8

UPLOAD_DIRNAME = "chat-uploads"

# token 只允许十六进制与短横线，防止 ``../`` 之类的注入。
TOKEN_RE = re.compile(r"^[0-9a-f]{32}$")

ALLOWED_SUFFIXES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif"}


class UploadError(Exception):
    """上传相关的可预期失败。"""


def uploads_root(lib_path):
    """附件目录的绝对路径。"""
    return os.path.join(os.path.expanduser(lib_path), UPLOAD_DIRNAME)


def ensure_root(lib_path):
    root = uploads_root(lib_path)
    os.makedirs(root, exist_ok=True)
    return root


def _suffix_for(filename, content_type):
    suffix = os.path.splitext(filename or "")[1].lower()
    if suffix in ALLOWED_SUFFIXES:
        return suffix
    # 文件名没有扩展名时，按 MIME 猜一个。
    guessed = mimetypes.guess_extension(content_type or "") or ""
    return guessed if guessed in ALLOWED_SUFFIXES else ".png"


def save_upload(lib_path, filename, content_type, payload):
    """保存一张上传的图片，返回附件描述。

    ``payload`` 是原始字节。返回的 dict 里有 token（回显用）、本地路径
    （给 LLM 拼 data URL 用）和 mime。
    """
    if not payload:
        raise UploadError("上传的文件是空的")
    if len(payload) > MAX_UPLOAD_BYTES:
        raise UploadError(
            f"图片超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限"
        )

    return _write_upload(
        lib_path, filename, content_type, [payload], len(payload))


async def save_upload_stream(lib_path, filename, content_type, chunks):
    """保存一张上传的图片，**边收边写**。

    ``chunks`` 是一个异步可迭代对象（通常是 ``UploadFile`` 的分块读取），
    每块是一段字节。文件被直接写进磁盘，内存里只有当前这一块。

    之前上传是把整个请求体 ``await upload_file.read()`` 进内存，然后才
    检查大小上限 —— 一个 8 × 500MB 的请求会把好几 GB 塞进内存，然后
    才被拒绝。流式写法让上限在写入的过程中就生效。
    """
    token = uuid.uuid4().hex
    root = ensure_root(lib_path)
    suffix = _suffix_for(filename, content_type)
    stored_name = f"{token}{suffix}"
    target = os.path.join(root, stored_name)

    size = 0
    try:
        with open(target, "wb") as fh:
            async for chunk in chunks:
                if not chunk:
                    continue
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise UploadError(
                        f"图片超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限"
                    )
                fh.write(chunk)
    except UploadError:
        _remove_quietly(target)
        raise
    except OSError as exc:
        _remove_quietly(target)
        raise UploadError(f"保存失败：{exc}")

    if size == 0:
        _remove_quietly(target)
        raise UploadError("上传的文件是空的")

    return _upload_descriptor(
        lib_path, token, stored_name, target, filename, content_type, size)


def _remove_quietly(path):
    try:
        os.remove(path)
    except OSError:
        pass


def _write_upload(lib_path, filename, content_type, chunks, size):
    """Write the chunks into the upload folder and describe the result."""
    token = uuid.uuid4().hex
    root = ensure_root(lib_path)
    suffix = _suffix_for(filename, content_type)
    stored_name = f"{token}{suffix}"
    target = os.path.join(root, stored_name)

    try:
        with open(target, "wb") as fh:
            for chunk in chunks:
                fh.write(chunk)
    except OSError as exc:
        _remove_quietly(target)
        raise UploadError(f"保存失败：{exc}")

    return _upload_descriptor(
        lib_path, token, stored_name, target, filename, content_type, size)


def _upload_descriptor(lib_path, token, stored_name, target, filename,
                       content_type, size):
    """The attachment description of a stored upload."""
    mime = content_type or mimetypes.guess_type(target)[0] or "image/png"
    if not mime.startswith("image/"):
        mime = "image/png"

    return {
        "token": token,
        "filename": os.path.basename(filename or stored_name),
        "storedName": stored_name,
        "mime": mime,
        "path": target,
        "size": size,
        "url": f"/api/chat/image/{token}",
    }


def resolve_upload(lib_path, token):
    """由 token 找到附件的本地路径。找不到或 token 非法时返回 ``None``。"""
    if not token or not TOKEN_RE.match(str(token)):
        return None
    root = uploads_root(lib_path)
    for suffix in sorted(ALLOWED_SUFFIXES):
        candidate = os.path.join(root, f"{token}{suffix}")
        if os.path.isfile(candidate):
            return candidate
    return None


def read_upload(lib_path, token):
    """读出附件的字节与 mime。找不到返回 ``(None, None)``。"""
    path = resolve_upload(lib_path, token)
    if not path:
        return None, None
    try:
        with open(path, "rb") as fh:
            payload = fh.read()
    except OSError:
        return None, None
    mime = mimetypes.guess_type(path)[0] or "image/png"
    return payload, mime


def describe_upload(lib_path, token):
    """把 token 还原成附件描述（给 LLM 拼多模态消息用）。"""
    path = resolve_upload(lib_path, token)
    if not path:
        return None
    mime = mimetypes.guess_type(path)[0] or "image/png"
    return {
        "kind": "upload",
        "token": token,
        "path": path,
        "mime": mime,
        "name": os.path.basename(path),
        # The panel draws a thumbnail for every attached image, and the
        # thumbnail has to survive a reload -- so the description carries
        # the URL the browser can fetch it from.
        "url": f"/api/chat/image/{token}",
    }


def purge_session_uploads(lib_path, tokens):
    """会话删除后清掉它的附件文件。

    文件缺失或已被清理都不算错误。
    """
    removed = 0
    for token in tokens or []:
        path = resolve_upload(lib_path, token)
        if not path:
            continue
        try:
            os.remove(path)
            removed += 1
        except OSError:
            pass
    return removed
