#!/usr/bin/env python3
"""
Image Manager Database — SQLite backend mirroring Eagle's library structure.

Schema:
  images:    Core image records (path, dimensions, hash, color, rating, notes)
  tags:      Unique tag names
  image_tags: Many-to-many join
  folders:   Hierarchical folder tree
"""

import sqlite3
import os
import hashlib
import json
import piexif
import re
import threading
import time
import tempfile
import uuid
import xml.etree.ElementTree as ET
from datetime import datetime
from PIL import Image, ExifTags
import imagehash

try:
    from . import task_result
except ImportError:  # pragma: no cover - loose-script execution
    import task_result

try:
    from . import image_http
except ImportError:  # pragma: no cover - loose-script execution
    import image_http

DB_VERSION = 1

# The meta-table key of the global proxy default. The value is one of
# ``image_http.PROXY_MODES`` — ``auto`` (measure the route), ``system``
# (follow the system proxy) or ``off`` (always connect directly).
PROXY_DEFAULT_MODE_KEY = "proxy_default_mode"

# The built-in model preset. Seeded on first run so a fresh library always has
# one usable preset instead of an empty catalogue; the fixed id lets the UI mark
# it as 系统预设 and refuse to delete it. Module scope (not a class attribute)
# because `_preset_row_to_dict` is a @staticmethod.
DEFAULT_PRESET_ID = "preset-default"
DEFAULT_PRESET_NAME = "默认方案"

# The reference marker the composer writes into a prompt: ``[图片 1 ]``.
#
# The numbering of the markers differs between the places a prompt is
# stored: the composer's panel keeps the *slot* numbering ("图一" is the
# first slot the user filled), the task row keeps the *provider* numbering
# (the slots that were empty are skipped). So the markers cannot be
# compared as they are.
#
# They are renumbered by their *rank* — the first picture a prompt talks
# about becomes 图1, the second becomes 图2, and so on. That makes the
# composer's numbering and the provider's numbering compare equal, while
# still telling two prompts apart that differ in *which* picture they point
# at: "把[图片 1 ]换成[图片 2 ]" and "把[图片 2 ]换成[图片 1 ]" stay
# different, so the panel cannot show the pictures of the wrong prompt.
#
# Renumbering by *order of appearance* would not do that — both of those
# prompts mention 图1 first, and would collapse into the same text.
#
# The renumbering is only used by the *fallback* lookup, which refuses to
# answer when it finds more than one candidate — so a prompt that could
# be mistaken for another one simply shows no picture rather than the
# wrong one.
_REF_MARKER_RE = re.compile(r"\[图(?:片)?\s?(\d{1,2})\s?\]")

# The orders ``list_images`` / ``list_images_advanced`` accept.
#
# ``ORDER BY`` cannot take a bound parameter, so the order has to be
# interpolated into the SQL text -- which means it has to be checked
# against a whitelist first. An unchecked order is an SQL injection
# hole: a caller that passes ``--sort "CASE WHEN (SELECT ...) THEN ..."``
# gets a subquery executed inside the query, and the same database holds
# the provider API keys.
#
# The values are **bare column names** (no table prefix): the callers
# build either ``ORDER BY <order>`` or ``ORDER BY i.<order>, i.id DESC``.
IMAGE_ORDER_BY = {
    "imported_at DESC": "imported_at DESC, id DESC",
    "imported_at ASC": "imported_at ASC, id ASC",
    "rating DESC": "rating DESC, imported_at DESC, id DESC",
    "rating ASC": "rating ASC, imported_at ASC, id ASC",
    "filename ASC": "filename ASC, id ASC",
    "filename DESC": "filename DESC, id DESC",
    "file_size DESC": "file_size DESC, imported_at DESC, id DESC",
    "file_size ASC": "file_size ASC, id ASC",
    "id DESC": "id DESC",
    "id ASC": "id ASC",
}

# The columns an ``ORDER BY`` may name. The list is deliberately short:
# only the columns the gallery actually sorts by.
IMAGE_ORDER_COLUMNS = frozenset({
    "imported_at", "rating", "filename", "file_size", "id",
    "width", "height", "format", "dominant_color", "note",
})

# The default order — the newest picture first, with the id as the
# tie-break (two pictures imported in the same second share a timestamp).
DEFAULT_IMAGE_ORDER = "imported_at DESC, id DESC"

# The rating range. The schema has a CHECK constraint on it, and the
# frontend renders the stars with ``'★'.repeat(rating)`` — a negative
# rating raises a RangeError there.
MIN_RATING = 0
MAX_RATING = 5


def _clamp_rating(rating):
    """Bring a rating into ``0..5``, as an integer.

    A fractional rating (3.7) passes the SQLite CHECK constraint (the
    column has REAL affinity) and would then break the star rendering,
    which assumes an integer — so the value is rounded here.
    """
    try:
        value = int(round(float(rating)))
    except (TypeError, ValueError):
        return MIN_RATING
    return max(MIN_RATING, min(MAX_RATING, value))


def safe_image_order(order, default=DEFAULT_IMAGE_ORDER, prefix=""):
    """Turn a caller-supplied order into a safe ``ORDER BY`` fragment.

    The order is a comma-separated list of ``column [ASC|DESC]`` terms.
    Every term is checked against :data:`IMAGE_ORDER_COLUMNS`; a term
    that is not a known column (or a subquery, or a function call)
    makes the **whole** order fall back to the default. A partly
    accepted order would be just as injectable as an unchecked one.

    ``prefix`` is put in front of every column -- the advanced search
    joins the ``images`` table as ``i``, so it needs ``i.filename`` and
    not ``filename``.

    Unknown values fall back to the default instead of being
    interpolated into the SQL: a sort key that is not in the whitelist
    is a typo (or an injection attempt), and neither is a reason to run
    arbitrary SQL.
    """
    fallback = _order_terms(default, prefix)
    if fallback is None:
        fallback = "imported_at DESC"
    if not order:
        return fallback
    terms = _order_terms(order, prefix)
    if terms is None:
        return fallback
    return terms


def _order_terms(order, prefix=""):
    """The validated terms of an ``ORDER BY``, or ``None`` if invalid."""
    terms = []
    for raw in str(order).split(","):
        term = raw.strip()
        if not term:
            continue
        parts = term.split()
        if len(parts) > 2:
            return None
        column = parts[0].strip('"').strip("`").strip("[]").lower()
        if column not in IMAGE_ORDER_COLUMNS:
            return None
        direction = parts[1].upper() if len(parts) == 2 else "DESC"
        if direction not in ("ASC", "DESC"):
            return None
        terms.append(f"{prefix}{column} {direction}")
    if not terms:
        return None
    return ", ".join(terms)


def _normalize_prompt_for_match(prompt):
    """A prompt stripped of everything that is not the user's own wording.

    Two things are normalised:

    * the reference markers — they are renumbered by their rank among the
      pictures the prompt talks about, so that the composer's numbering
      and the provider's numbering compare equal;
    * the machine-written reference block — it is written for the model,
      not for the person.

    Everything else is left alone: a loose comparison would show the
    pictures of a *different* prompt.
    """
    text = str(prompt or "")
    if not text:
        return ""
    try:
        from . import reference_hints
        text = reference_hints.strip_reference_block(text)
    except Exception:  # noqa: BLE001 - the block is a nicety, not a must
        pass

    # The pictures this prompt talks about, in the order their numbers
    # appear — the picture "图1" is the one that comes first.
    numbers = sorted({int(m.group(1)) for m in _REF_MARKER_RE.finditer(text)})
    rank = {number: index + 1 for index, number in enumerate(numbers)}

    def renumber(match):
        return "[图%d]" % rank[int(match.group(1))]

    text = _REF_MARKER_RE.sub(renumber, text)
    return " ".join(text.split())

# The seeded default channel (defaults.py → provider_id "default"). It is
# OpenTu's LEGACY_DEFAULT_PROVIDER_PROFILE_ID — a MANAGED profile
# (provider-toggle-utils.ts:19-24), so it cannot be deleted and its enable
# switch is disabled.
DEFAULT_PROVIDER_ID = "default"

# The Tuzi-managed account profiles (defaults.py → "tuzi-managed-<group>").
# OpenTu's managed set as well (provider-toggle-utils.ts:10-24).
TUZI_MANAGED_PROVIDER_PREFIX = "tuzi-managed-"

# OpenTu's BUILT_IN_TUZI_PROVIDER_IDS (provider-toggle-utils.ts:11-17): the
# legacy default channel plus the four built-in Tuzi account groups. They are
# MANAGED — the settings dialog refuses to delete them and disables their
# enable switch.
BUILT_IN_PROVIDER_IDS = (
    DEFAULT_PROVIDER_ID,
    "tuzi-origin",
    "tuzi-mix",
    "tuzi-codex",
    "tuzi-business",
)

# The default text model of a fresh library. Kept in sync with
# ``api_config.DEFAULT_TEXT_MODEL`` — that module is the canonical home for
# it, but ``db`` must not import it at module scope (``db`` also runs as a
# loose script, and ``api_config`` uses a package-relative import). The
# lazy helper below reads the real value; this copy is only the fallback
# for when the import cannot be made.
DEFAULT_TEXT_MODEL = "deepseek-v4.1-flash-1017"

# The default image model of a fresh library — same arrangement as
# ``DEFAULT_TEXT_MODEL``: the canonical home is ``api_config``, this copy is
# only the fallback for when the import cannot be made.
DEFAULT_IMAGE_MODEL = "gpt-image-2.5-sunburst"


def _default_text_model():
    """The canonical default text model name, read from ``api_config``.

    ``api_config`` is the single source of truth; this indirection keeps
    ``db`` free of a hard dependency on it (see ``DEFAULT_TEXT_MODEL``).
    """
    try:
        from . import api_config
        return getattr(api_config, "DEFAULT_TEXT_MODEL", DEFAULT_TEXT_MODEL)
    except ImportError:
        try:
            import api_config
            return getattr(api_config, "DEFAULT_TEXT_MODEL", DEFAULT_TEXT_MODEL)
        except ImportError:
            return DEFAULT_TEXT_MODEL


def _default_image_model():
    """The canonical default image model name, read from ``api_config``.

    Mirrors ``_default_text_model`` — see ``DEFAULT_IMAGE_MODEL``.
    """
    try:
        from . import api_config
        return getattr(api_config, "DEFAULT_IMAGE_MODEL", DEFAULT_IMAGE_MODEL)
    except ImportError:
        try:
            import api_config
            return getattr(api_config, "DEFAULT_IMAGE_MODEL", DEFAULT_IMAGE_MODEL)
        except ImportError:
            return DEFAULT_IMAGE_MODEL


def _copy_atomically(source, target):
    """Copy a file into place without ever exposing a half-written file.

    The copy lands on a temporary name **in the same directory** (so
    ``os.replace`` is atomic — it is only atomic within one
    filesystem), and is then moved onto the target.
    """
    import shutil
    directory = os.path.dirname(os.path.abspath(target)) or "."
    handle, temp_path = tempfile.mkstemp(
        prefix=".magpie-copy-", suffix=os.path.splitext(target)[1],
        dir=directory)
    os.close(handle)
    try:
        shutil.copy2(source, temp_path)
        os.replace(temp_path, target)
        temp_path = None
    finally:
        if temp_path is not None:
            try:
                os.remove(temp_path)
            except OSError:
                pass


def _copy_and_hash_atomically(source, directory, suffix):
    """Copy a file into ``directory`` while computing its md5.

    The library names its files after the content's md5, so importing a
    picture means reading it (for the hash) and then reading it **again**
    (for the copy). Two full reads of every file — on a 10k-image import
    that is 20k reads instead of 10k, and the hash pass alone was 58% of
    the import time.

    This does both in one pass: the bytes are read once, fed to the hash
    and written out at the same time. The file lands on a temporary name
    first and is only moved to its final (md5-named) place by the caller,
    so a half-written file is never visible.

    Returns ``(md5_hexdigest, temp_path)``. The caller moves the file
    into place and cleans the temporary file up if it does not.
    """
    import shutil
    digest = hashlib.md5()
    handle, temp_path = tempfile.mkstemp(
        prefix=".magpie-copy-", suffix=suffix, dir=directory)
    try:
        with open(source, 'rb') as reader:
            with os.fdopen(handle, 'wb') as writer:
                while True:
                    chunk = reader.read(1024 * 1024)
                    if not chunk:
                        break
                    digest.update(chunk)
                    writer.write(chunk)
    except Exception:
        try:
            os.remove(temp_path)
        except OSError:
            pass
        raise
    # ``copy2`` also carries the timestamps over; the file's own mtime is
    # recorded separately in the database, so the copy's timestamps are
    # not needed — but keeping them does no harm.
    try:
        shutil.copystat(source, temp_path)
    except OSError:
        pass
    return digest.hexdigest(), temp_path


def _is_animated_gif(img):
    """Whether an image is an animated GIF with more than one frame.

    Pillow writes such a picture back as a single frame, so the animation
    would be lost. A static GIF is safe to re-save, an animated one is
    not.
    """
    if getattr(img, "format", "") != "GIF":
        return False
    try:
        return int(getattr(img, "n_frames", 1)) > 1
    except Exception:  # noqa: BLE001 - a broken header is not animated
        return False


def _log_warning(message):
    """Report a problem that the caller could not act on itself."""
    try:
        print(f"  [Magpie] {message}")
    except Exception:  # pragma: no cover - a broken console
        pass


def _write_image_atomically(img, filepath, exif_bytes=None):
    """Write the picture to a temporary file and move it into place.

    ``img.save(filepath)`` writes straight into the original file, so a
    crash (or a full disk) halfway through left a half-written picture
    behind — and the original bytes were gone.

    ``os.replace`` is atomic on every platform Magpie runs on (Windows
    included, since Python 3.3), so the file on disk is either the old
    one or the new one — never a mixture.

    The temporary file is created in the **same directory** as the
    target, because ``os.replace`` is only atomic within one
    filesystem.
    """
    directory = os.path.dirname(os.path.abspath(filepath)) or "."
    handle, temp_path = tempfile.mkstemp(
        prefix=".magpie-tmp-", suffix=os.path.splitext(filepath)[1],
        dir=directory)
    os.close(handle)
    try:
        # Pillow picks the format from the file name — the temporary
        # name carries the original suffix, so the format is the same.
        save_kwargs = {"quality": 95}
        if exif_bytes is not None:
            save_kwargs["exif"] = exif_bytes
        img.save(temp_path, **save_kwargs)
        os.replace(temp_path, filepath)
        temp_path = None
    finally:
        if temp_path is not None:
            try:
                os.remove(temp_path)
            except OSError:
                pass


def _normalize_proxy_mode(value):
    """The proxy mode of a stored channel.

    Three positions — 「自动」 (``auto``), 「跟随系统」 (``system``) and
    「直连」 (``off``). ``auto`` measures the route once and picks the one
    that works, because the right answer depends on the machine rather
    than on the app.

    A historical ``custom`` — a channel that once carried a hand-written
    proxy address in ``proxy_url`` — degrades to ``off``: the address is no
    longer read, and inheriting the *system* proxy would silently route
    the traffic somewhere the user never picked. Everything else
    (including an empty value) becomes ``auto``.
    """
    return image_http.normalize_proxy_mode(value)


def _normalize_endpoint_mode(value):
    """The endpoint selection mode of a stored channel.

    ``auto`` is the 「自动选择」 position, ``manual`` is a hand-picked
    endpoint. The mode belongs to the channel, so it is stored with it —
    otherwise the endpoint panel forgot the choice on every reopen.
    """
    mode = str(value or '').strip().lower()
    if mode == 'manual':
        return 'manual'
    return 'auto'


class _BKTree:
    """BK-tree for Hamming-distance lookup over perceptual hashes."""

    def __init__(self, distance):
        self.distance = distance
        self.root = None

    def add(self, item):
        if self.root is None:
            self.root = [item, {}]
            return
        node = self.root
        while True:
            dist = self.distance(item, node[0])
            children = node[1]
            if dist in children:
                node = children[dist]
            else:
                children[dist] = [item, {}]
                return

    def search(self, item, threshold):
        if self.root is None:
            return []
        matches = []
        stack = [self.root]
        while stack:
            candidate, children = stack.pop()
            dist = self.distance(item, candidate)
            if dist <= threshold:
                matches.append(candidate)
            low = dist - threshold
            high = dist + threshold
            for edge_dist, child in children.items():
                if low <= edge_dist <= high:
                    stack.append(child)
        return matches

SCHEMA = """
CREATE TABLE IF NOT EXISTS images (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    filepath    TEXT UNIQUE NOT NULL,
    filename    TEXT NOT NULL,
    file_size   INTEGER,
    width       INTEGER,
    height      INTEGER,
    format      TEXT,
    md5         TEXT,
    phash       TEXT,
    dhash       TEXT,
    dominant_color TEXT,
    palette     TEXT,
    rating      INTEGER DEFAULT 0 CHECK(rating >= 0 AND rating <= 5),
    note        TEXT DEFAULT '',
    folder_id   INTEGER REFERENCES folders(id),
    created_at  TEXT,
    modified_at TEXT,
    imported_at TEXT DEFAULT (datetime('now','localtime')),
    -- AI generation provenance: the prompt, the model/provider and the
    -- reference images the image was generated from. Empty for images that
    -- were imported from disk rather than produced by a model.
    gen_prompt   TEXT DEFAULT '',
    gen_model    TEXT DEFAULT '',
    gen_provider TEXT DEFAULT '',
    gen_refs_json TEXT DEFAULT '[]',
    -- Layer decomposition of this picture: the group of layers the
    -- upstream returned together (background + cut-outs), normalised to
    -- [{"imageId", "zIndex", "name", "bbox": [x, y, w, h] | null, "url"}]
    -- with bbox in 0..1 fractions of the whole picture. Empty for a
    -- single-layer picture.
    gen_layers_json TEXT DEFAULT '[]',
    -- 预览里编辑的生成结果：图片照样落盘并可通过 id 查看，但不出现在
    -- 图库列表里（记录只挂在被编辑的那张原图下面）。
    hidden_in_gallery INTEGER DEFAULT 0,
    -- 图库置顶：非 NULL 时这张图永远排在当前文件夹 (或「所有图片」) 的第一批，
    -- 多张置顶按 pinned_at 倒序；取消置顶写回 NULL，图片回落到原排序。
    pinned_at   TEXT DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS tags (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS image_tags (
    image_id INTEGER REFERENCES images(id) ON DELETE CASCADE,
    tag_id   INTEGER REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (image_id, tag_id)
);

CREATE TABLE IF NOT EXISTS folders (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    name      TEXT NOT NULL,
    parent_id INTEGER REFERENCES folders(id),
    -- 归档状态。归档只是把项目从「进行中」列表里收起来，图片本身
    -- 仍然留在库里，随时可以恢复。
    archived     INTEGER DEFAULT 0,
    archived_at  TEXT
);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);

-- ── Skills (SKILL.md packages under <lib>/skills/<name>/) ────────────
-- The skill directory on disk is the source of truth; this table only
-- holds the metadata the directory can't express: whether the user has
-- trusted the skill enough to let its scripts run, and where it came
-- from.
CREATE TABLE IF NOT EXISTS skills (
    name        TEXT PRIMARY KEY,
    description TEXT DEFAULT '',
    enabled     INTEGER DEFAULT 0,
    source      TEXT DEFAULT 'manual',
    -- 中文显示名。目录名（name）必须是英文的安全标识，显示名可以
    -- 是中文 —— 它只出现在界面上，不参与任何路径拼接。
    display_name TEXT DEFAULT '',
    created_at  TEXT,
    updated_at  TEXT
);

-- ── AI provider configuration (ported from OpenTu provider profiles) ──
CREATE TABLE IF NOT EXISTS providers (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    icon_url            TEXT DEFAULT '',
    homepage_url        TEXT DEFAULT '',
    provider_type       TEXT DEFAULT 'openai-compatible',
    auth_type           TEXT DEFAULT 'bearer',
    api_format          TEXT DEFAULT 'openai',
    base_url            TEXT DEFAULT '',
    api_key             TEXT DEFAULT '',
    enabled             INTEGER DEFAULT 1,
    capabilities_json   TEXT DEFAULT '{}',
    extra_headers_json  TEXT DEFAULT '{}',
    pricing_url         TEXT DEFAULT '',
    cny_per_usd         REAL DEFAULT 0,
    pricing_group       TEXT DEFAULT '',
    prefer_async        INTEGER DEFAULT 0,
    models_json         TEXT DEFAULT '[]',
    catalog_json        TEXT DEFAULT '{}',
    proxy_url           TEXT DEFAULT '',
    created_at          TEXT DEFAULT (datetime('now','localtime')),
    updated_at          TEXT DEFAULT (datetime('now','localtime'))
);

-- ── Model presets (OpenTu model preset store) ─────────────────────────
CREATE TABLE IF NOT EXISTS provider_presets (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    image_route TEXT DEFAULT '',
    video_route TEXT DEFAULT '',
    text_route  TEXT DEFAULT '',
    segment_route TEXT DEFAULT '',
    active      INTEGER DEFAULT 0,
    created_at  TEXT DEFAULT (datetime('now','localtime'))
);

-- ── Pricing cache (OpenTu model-pricing-service cache) ────────────────
CREATE TABLE IF NOT EXISTS pricing_cache (
    provider_id      TEXT PRIMARY KEY,
    payload_json     TEXT DEFAULT '{}',
    fetched_at       INTEGER DEFAULT 0,
    source_signature TEXT DEFAULT ''
);

-- ── Persistent AI task queue (ported from OpenTu task queue service) ──
CREATE TABLE IF NOT EXISTS tasks (
    id              TEXT PRIMARY KEY,
    type            TEXT DEFAULT 'image',
    status          TEXT DEFAULT 'pending',
    phase           TEXT DEFAULT 'submitting',
    prompt          TEXT DEFAULT '',
    model           TEXT DEFAULT '',
    provider_id     TEXT DEFAULT '',
    provider_name   TEXT DEFAULT '',
    base_url        TEXT DEFAULT '',
    api_format      TEXT DEFAULT 'openai',
    params_json     TEXT DEFAULT '{}',
    result_json     TEXT DEFAULT '',
    error           TEXT DEFAULT '',
    -- The machine-readable extras of a failure: the raw provider answer,
    -- the request id and the provider error code. The row itself keeps the
    -- short message, so a 400 is a sentence and not a wall of provider
    -- JSON (OpenTu ``TaskError.details``).
    error_details_json TEXT DEFAULT '',
    progress        INTEGER DEFAULT 0,
    image_id        INTEGER,
    folder_id       INTEGER,
    archived        INTEGER DEFAULT 0,
    created_at      TEXT DEFAULT (datetime('now','localtime')),
    started_at      TEXT,
    completed_at    TEXT,
    -- OpenTu 1.1.29 task-queue parity columns. The browser build keeps the
    -- workflow/batch linkage inside ``Task.params``; the server keeps it in
    -- dedicated columns so it can be indexed and queried without parsing JSON.
    --
    --   workflow_id / workflow_step_id  the two-way link between a task and
    --     the workflow step that spawned it (OpenTu ``step.result.taskId``).
    --   batch_id / batch_index /
    --   batch_total / global_index      the batch slot a task occupies
    --     (OpenTu ``createQueueTask``).
    --   remote_id                       the upstream task id for async providers.
    --   error_code                      machine-readable failure code
    --     (OpenTu ``TaskError.code``).
    --   execution_token                 guards against a stale execution
    --     writing over a retried task (OpenTu's ``symbol`` execution token).
    workflow_id     TEXT DEFAULT '',
    workflow_step_id TEXT DEFAULT '',
    batch_id        TEXT DEFAULT '',
    batch_index     INTEGER DEFAULT 0,
    batch_total     INTEGER DEFAULT 0,
    global_index    INTEGER DEFAULT 0,
    remote_id       TEXT DEFAULT '',
    error_code      TEXT DEFAULT '',
    execution_token TEXT DEFAULT '',
    -- The submission request id (OpenTu
    -- ``image-generation-recovery-service.ts``). It travels in the
    -- ``X-Request-Id`` header, so a broken connection can be resolved by
    -- asking the upstream whether the request produced a picture.
    --
    -- It is separate from ``remote_id``: that one holds the *upstream
    -- task id* of an async provider, this one identifies the submission.
    request_id      TEXT DEFAULT ''
);

-- ── 任务计数器（由触发器维护）─────────────────────────────────────────
--
-- 队列面板上有五个 tab，每个 tab 头上有一个数字。那五个数字以前是
-- 「每次事件都全表 GROUP BY 一次」算出来的 ——
-- ``SELECT status, archived, COUNT(*) FROM tasks GROUP BY status, archived``。
--
-- 一个任务在队列里会经历好几次状态跃迁（pending → processing →
-- completed），每一次跃迁都发一个 SSE 事件，每个事件都要重新扫一遍
-- 整张 tasks 表。20 个并发任务每秒能触发几十次全表扫描 —— 而这些
-- 数字在两次扫描之间**一次都没有变**。
--
-- 现在这张小表由**触发器**维护：任何对 tasks 的插入、状态改变、
-- 归档、删除，SQLite 自己就把计数加减好。于是读计数变成一次
-- 「SELECT n FROM task_counts WHERE ...」—— O(1)，和表有多大无关。
--
-- 用触发器而不是在 Python 里维护内存计数器，是因为写库的路径不止
-- 一条：队列、任务面板的手动归档、批量删除、直接调用 db 层的接口……
-- 触发器是**唯一**能保证「不漏掉任何一条写路径」的办法 —— 它挂在
-- 表上，谁写都算得到。
CREATE TABLE IF NOT EXISTS task_counts (
    status   TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    n        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (status, archived)
);

-- 插入一行任务。
CREATE TRIGGER IF NOT EXISTS trg_task_counts_insert
AFTER INSERT ON tasks
BEGIN
    INSERT INTO task_counts(status, archived, n) VALUES (NEW.status, NEW.archived, 1)
    ON CONFLICT(status, archived) DO UPDATE SET n = n + 1;
END;

-- 状态变了（或者归档标记变了）—— 从旧的那格挪到新的那一格。
CREATE TRIGGER IF NOT EXISTS trg_task_counts_update
AFTER UPDATE OF status, archived ON tasks
WHEN OLD.status IS NOT NEW.status OR OLD.archived IS NOT NEW.archived
BEGIN
    UPDATE task_counts SET n = n - 1
     WHERE status = OLD.status AND archived = OLD.archived;
    DELETE FROM task_counts WHERE status = OLD.status AND archived = OLD.archived AND n <= 0;
    INSERT INTO task_counts(status, archived, n) VALUES (NEW.status, NEW.archived, 1)
    ON CONFLICT(status, archived) DO UPDATE SET n = n + 1;
END;

-- 任务没了。
CREATE TRIGGER IF NOT EXISTS trg_task_counts_delete
AFTER DELETE ON tasks
BEGIN
    UPDATE task_counts SET n = n - 1
     WHERE status = OLD.status AND archived = OLD.archived;
    DELETE FROM task_counts WHERE status = OLD.status AND archived = OLD.archived AND n <= 0;
END;

CREATE INDEX IF NOT EXISTS idx_images_phash ON images(phash);
CREATE INDEX IF NOT EXISTS idx_images_rating ON images(rating);
CREATE INDEX IF NOT EXISTS idx_images_folder ON images(folder_id);
CREATE INDEX IF NOT EXISTS idx_image_tags_image ON image_tags(image_id);
CREATE INDEX IF NOT EXISTS idx_image_tags_tag ON image_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);
-- ``/api/images`` 想知道每张图有没有关联的生成任务，用的是
-- ``(SELECT COUNT(*) FROM tasks WHERE tasks.image_id = images.id)``。
-- 没有这个索引的话，SQLite 会对每张图**全表扫描** tasks —— 738 行的
-- 任务表 × 每页 60 张图 = 4 万多次行比较，一个本来 3ms 的查询变成
-- 1000ms。图库每次刷新都要等它，于是整个页面「载入特别慢」。
--
-- 这个索引把子查询从「全表扫描」变成「按索引定位」，实测 1068ms → 3ms。
CREATE INDEX IF NOT EXISTS idx_tasks_image ON tasks(image_id);

-- ── 图库列表的索引 ──────────────────────────────────────────────────────
--
-- ``imported_at`` 是**所有**列表接口的默认排序键：``/api/images`` 的
-- 「最新」(gallery.py 的 sort_map)、``/api/picker/images`` 的默认排序、
-- ``db.list_images`` 的默认 order，还有每个文件夹的封面
-- (``ORDER BY imported_at DESC, id DESC LIMIT 3``) 全都用它。
--
-- 没有索引时，EXPLAIN QUERY PLAN 给的是 ``SCAN i`` 加
-- ``USE TEMP B-TREE FOR ORDER BY`` —— 每一页列表都要把整张 images 表
-- 扫一遍再排一次序。图库首屏、翻页、切筛选器、文件夹侧栏的封面，
-- 每一处都付一次全表排序的钱。
--
-- id 是所有排序的 tie-break（``imported_at`` 只到秒，同一秒导入的图片
-- 会撞时间戳），所以它排在索引的第二位，让整个排序都能由索引直接给出。
CREATE INDEX IF NOT EXISTS idx_images_imported ON images(imported_at DESC, id DESC);

-- 「按文件名」排序（sort=name）和文件名模糊搜索（``i.filename LIKE ?``）
-- 都走这一列。
CREATE INDEX IF NOT EXISTS idx_images_filename ON images(filename);

-- 「按评分」排序（sort=rating）和评分筛选（``i.rating = ?``）。
--
-- 排序键是 ``rating DESC, imported_at DESC, id DESC`` —— 三个键都要
-- 在索引里，索引才能直接给出顺序（否则 SQLite 得再排一遍：``USE TEMP
-- B-TREE FOR LAST 2 TERMS OF ORDER BY``）。
--
-- 加上评分筛选时更快：``SEARCH ... USING COVERING INDEX``，扫到第 60 行
-- 就停 —— 实测 1 万张图的库上从 1.64ms 降到 0.02ms。
CREATE INDEX IF NOT EXISTS idx_images_rating_sort
    ON images(rating, imported_at DESC, id DESC);

-- 「按大小」排序（sort=size）：同样的道理 —— 三个键都要在索引里。
CREATE INDEX IF NOT EXISTS idx_images_size_sort
    ON images(file_size, imported_at DESC, id DESC);

-- 格式筛选写的是 ``UPPER(i.format) = UPPER(?)``（gallery.py 的
-- ``_image_filter_clauses``）。普通的 ``idx_images_format`` 对一个套了
-- ``UPPER()`` 的表达式是**用不上**的 —— SQLite 只会去匹配表达式本身，
-- 所以这里建的是函数索引。
CREATE INDEX IF NOT EXISTS idx_images_format_upper ON images(UPPER(format));

-- 标签名是按小写存的（``add_tag`` 会 ``.lower()``），但查询时写的是
-- ``LOWER(t.name) = LOWER(?)``。同样，普通的 UNIQUE 索引帮不上忙，
-- 需要函数索引才能让这条 EXISTS 子查询走索引而不是逐行扫 tags。
CREATE INDEX IF NOT EXISTS idx_tags_name_lower ON tags(LOWER(name));

-- 任务面板的五个 tab 数字来自 ``GROUP BY status, archived``，而每一条
-- 任务列表查询都带着 ``archived=0``。这两个条件一起出现，单独一个
-- ``idx_tasks_status`` 只能覆盖一半，另一半要回表过滤。
CREATE INDEX IF NOT EXISTS idx_tasks_status_archived
    ON tasks(status, archived, created_at DESC);

-- ── Chat panel: conversation history ──────────────────────────────────
-- The gallery's chat drawer keeps every conversation in the library
-- database so it survives restarts. ``chat_messages.images_json`` holds
-- the attachments of a turn (session uploads and library images), and
-- ``tool_calls_json`` holds the tool-call trace that the agent produced.
CREATE TABLE IF NOT EXISTS chat_sessions (
    id              TEXT PRIMARY KEY,
    title           TEXT DEFAULT '',
    agent_name      TEXT DEFAULT 'chat',
    model           TEXT DEFAULT '',
    created_at      TEXT DEFAULT (datetime('now','localtime')),
    updated_at      TEXT DEFAULT (datetime('now','localtime')),
    -- 这条会话属于哪张批量画布（文本生成的历史对话按画布过滤）
    canvas_id       TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id      TEXT NOT NULL,
    role            TEXT DEFAULT 'user',
    content         TEXT DEFAULT '',
    images_json     TEXT DEFAULT '[]',
    tool_calls_json TEXT DEFAULT '[]',
    created_at      TEXT DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, id);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated ON chat_sessions(updated_at);

-- 对话记录的标题回填（``chat/store.py`` 的 ``_backfill_titles``）要找
-- 每个会话的第一条 user 消息：``MIN(id) ... WHERE role='user' GROUP BY
-- session_id``。没有索引时这是对整张 chat_messages 的分组扫描，
-- 而它在**每一次**会话列表刷新时都会跑一遍。
CREATE INDEX IF NOT EXISTS idx_chat_messages_role_session
    ON chat_messages(role, session_id, id);

-- ── Chat panel: pinned gallery references ────────────────────────────
-- The pictures the user pinned into the composer but has NOT sent yet.
--
-- They used to live only in the browser's memory, so a refresh threw
-- them away and switching conversations mixed them up (the list belonged
-- to no session in particular). Storing them per session fixes both.
--
-- ``image_id`` points at ``images.id`` — the reference IS a library
-- picture, so there is nothing else to store about it.
CREATE TABLE IF NOT EXISTS chat_references (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL,
    image_id    INTEGER NOT NULL,
    position    INTEGER DEFAULT 0,
    created_at  TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE(session_id, image_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_references_session ON chat_references(session_id, position);

-- ── Prompt library (历史提示词 / 我的收藏) ───────────────────────────
--
-- The composer's prompt history and the user's starred prompts live here,
-- in the same library.db as the pictures — so a prompt survives a browser
-- wipe and follows the library to another machine.
--
-- ``favorite`` is the 「我的收藏」marker; ``pinned`` is the older 「置顶」
-- marker. They are deliberately separate: a pinned prompt is one that
-- floats to the top of the list, a favorite one is one the user keeps
-- around on purpose (and the inline ghost completion reads it).
--
-- ``title`` is the name of a saved prompt scheme — the prompt *content* is
-- the wording, the title is what the user calls it. It is empty for the
-- plain history entries (the composer saves the wording only).
--
-- ``cover_image_id`` points at the cover thumbnail of a saved scheme. The
-- cover is a **library picture** like any other: the browser stitches the
-- reference images and the generated image into one canvas, uploads the
-- result through the gallery's own import path, and the prompt only
-- remembers the row id. That way the cover can be thumbnailed, shown and
-- cleaned up with the rest of the library.
--
-- ``ref1_image_id`` / ``ref2_image_id`` / ``gen_image_id`` keep the three
-- pictures apart. The cover is their stitched result; these are the
-- originals, so the panel can lay them out the way the user arranged
-- them — one big picture and one or two small ones beside it. They are
-- optional: a scheme without a cover still works.
CREATE TABLE IF NOT EXISTS prompts (
    id             TEXT PRIMARY KEY,
    content        TEXT NOT NULL,
    title          TEXT DEFAULT '',
    category       TEXT DEFAULT 'image',
    favorite       INTEGER DEFAULT 0,
    pinned         INTEGER DEFAULT 0,
    cover_image_id INTEGER REFERENCES images(id),
    -- The three pictures of a scheme, kept apart: the first reference,
    -- the second reference and the generated picture. The cover is the
    -- stitched version of them; these are the originals, so the card
    -- can lay them out the way the user arranged them.
    ref1_image_id  INTEGER REFERENCES images(id),
    ref2_image_id  INTEGER REFERENCES images(id),
    gen_image_id   INTEGER REFERENCES images(id),
    -- 归档状态。归档只是把这条提示词从「进行中」列表里收起来，
    -- 提示词本身（文案、封面、那几张原图）都还在库里，取消归档后
    -- 原样回来。
    archived       INTEGER DEFAULT 0,
    archived_at    TEXT,
    -- 这张卡**自己拥有**的图片 id（JSON 数组）。
    --
    -- 卡片上的图分两种：一种是**为这张卡上传**的（封面、用户在编辑器
    -- 里挑的新图），一种是**图库里本来就有的**（用户从项目图库里挑的
    -- 参考图）。删卡片时只能删前一种 —— 后一种是用户的图，删了卡片
    -- 不该把它从图库里带走。
    --
    -- 助手建的卡片尤其要分清：它挂上去的常常是用户项目里已有的图。
    own_images     TEXT DEFAULT '[]',
    -- 指令的四模块池图（JSON 数组 [{imageId, slotType}]）。slotType 与批量
    -- 画布参考图池的固定槽位一致：fourView/person/mood/sellingPoint。
    -- 只用于 category='instruction'；图片类提示词仍用上面三个单图列。
    pool_images    TEXT DEFAULT '[]',
    created_at     TEXT DEFAULT (datetime('now','localtime')),
    updated_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_prompts_created ON prompts(created_at);
CREATE INDEX IF NOT EXISTS idx_prompts_favorite ON prompts(favorite);

-- ── 风格库 (StyleKit) ───────────────────────────────────────────────────
-- 一套 StyleKit = 3~5 张同风异物参考图 + 全维度风格限制文本。提交任务时
-- 服务端把提示词里的 @风格名 展开为限制文本并把参考图前置注入 refs。
-- JSON 列用 TEXT 存，键名与前端 StyleKit 字段对齐（见 styles/store.py）。
CREATE TABLE IF NOT EXISTS style_kits (
    id                  TEXT PRIMARY KEY,
    slug                TEXT,
    name                TEXT NOT NULL UNIQUE,
    category            TEXT DEFAULT '商业棚拍',
    version             TEXT DEFAULT 'v1.0',
    description         TEXT DEFAULT '',
    references_json     TEXT DEFAULT '[]',
    adaptive_layout_json TEXT DEFAULT '{}',
    guidelines_json     TEXT DEFAULT '{}',
    colors_json         TEXT DEFAULT '[]',
    typography_json     TEXT DEFAULT '{}',
    avoid_rules         TEXT DEFAULT '',
    lock_profile_json   TEXT DEFAULT '{}',
    output_options_json TEXT DEFAULT '{}',
    api_defaults_json   TEXT DEFAULT '{}',
    own_images          TEXT DEFAULT '[]',
    favorite            INTEGER DEFAULT 0,
    pinned              INTEGER DEFAULT 0,
    archived            INTEGER DEFAULT 0,
    archived_at         TEXT,
    usage_count         INTEGER DEFAULT 0,
    created_at          TEXT DEFAULT (datetime('now','localtime')),
    updated_at          TEXT
);

CREATE INDEX IF NOT EXISTS idx_styles_created ON style_kits(created_at);
CREATE INDEX IF NOT EXISTS idx_styles_name ON style_kits(name);

-- ── 批量生图画布 ─────────────────────────────────────────────────────
--
-- 一张「画布」= 一批生成卡片。每张卡片固定绑一张基准主图 + 一张参考图
-- + 一条提示词 + 一组生成参数。
--
-- 卡片和任务队列是两回事：卡片是**编排**（还没提交），任务是**执行**
-- （已经进了队列）。``batch_canvas_cards.task_id`` 是两者的桥。
CREATE TABLE IF NOT EXISTS batch_canvases (
    id          TEXT PRIMARY KEY,
    name        TEXT DEFAULT '',
    folder_id   INTEGER,
    -- 画布级的生成参数（模型 / 宽高比 / 分辨率 / 数量）。
    --
    -- 「全局参数 + 单卡可改」：全局参数是**默认值**，每张卡片还有
    -- 自己的 ``params_json``，改卡片不影响别的卡片。
    params_json TEXT DEFAULT '{}',
    -- 画布级的**全局提示词** —— 一段所有卡片共用的提示词。
    --
    -- 它跟 ``params_json`` 分开存：那份参数表会被整个发给上游模型，
    -- 提示词混在里面就成了每次生图都带的「莫名其妙的话」。
    global_prompt TEXT DEFAULT '',
    -- 全局提示词**已经套用到卡片上的那一份**。
    --
    -- 跟 ``global_prompt`` 一比就知道卡片用的是不是最新版 ——
    -- 不一样就说明「改了还没套用」。
    global_prompt_applied TEXT DEFAULT '',
    -- 这张画布「文本生成」绑定的图库助手会话 id（持久）。
    -- 让每块画布拥有自己的一条持续对话，刷新 / 切回来接着聊。
    chat_session_id TEXT DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now','localtime')),
    updated_at  TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS batch_canvas_cards (
    id            TEXT PRIMARY KEY,
    canvas_id     TEXT NOT NULL,
    slot          INTEGER DEFAULT 0,
    title         TEXT DEFAULT '',
    prompt        TEXT DEFAULT '',
    model         TEXT DEFAULT '',
    params_json   TEXT DEFAULT '{}',
    -- 用户在这张卡上**显式改过**的东西（参数 id → 值，外加 "model"）。
    --
    -- 为什么要有这一列：卡片的 ``params_json`` 是**创建那一刻**的
    -- 快照，而画布顶部的生成参数是**默认值**。没有 overrides 就
    -- 分不清「这张卡的值是用户特意改的」还是「建卡时的旧快照」——
    -- 于是顶部一改，卡片要么不跟（不一致），要么全跟（用户的单卡
    -- 修改被冲掉）。
    --
    -- 有了它，合成的规则就很清楚：
    --     顶部默认值  <  卡片 overrides
    -- 而 ``params_json`` 退化成「这张卡当前的完整参数」，由后端
    -- 在生成时合成，省得前端各算各的。
    overrides_json TEXT DEFAULT '{}',
    -- 这一张卡**已经带上了哪一版全局提示词**。
    --
    -- 为什么单独一列，而不是塞进 ``params_json``：``params_json`` 会被
    -- ``merge_card_params`` 整个发给上游模型，塞进去就成了每次生图
    -- 都带的「莫名其妙的话」。
    global_prompt TEXT DEFAULT '',
    main_image_id INTEGER,
    ref_image_id  INTEGER,
    task_id       TEXT DEFAULT '',
    status        TEXT DEFAULT 'ready',
    -- 这张卡是不是被用户**单独微调过**。
    --
    -- 1 = 保护状态：用户在卡片上改过提示词（或者改了参数），全局提示词
    -- 的自动同步**不再碰它** —— 否则用户精心改过的那句话会被顶部的
    -- 全局改写悄悄冲掉。
    --
    -- 0 = 跟随全局：顶部的全局提示词一改，这张卡自动跟上。
    detached      INTEGER DEFAULT 0,
    created_at    TEXT DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_batch_cards_canvas ON batch_canvas_cards(canvas_id, slot);

-- 画布按更新时间排序 —— 历史列表就是按它排的。
--
-- 没有索引的话每次列画布都要**全表扫描 + 排序**。画布不多的时候
-- 无所谓，但那张表只增不减（删掉的画布是真删了，可留下的越攒越多），
-- 所以给它一个索引。
CREATE INDEX IF NOT EXISTS idx_batch_canvases_updated
    ON batch_canvases(updated_at DESC, created_at DESC);

-- ── 批量生图画布的卡片结果 ────────────────────────────────────────────
--
-- 为什么单独一张表：``batch_canvas_cards`` 上的 ``task_id`` 和
-- ``result_image_id`` 是**单值**列 —— 一张卡只装得下一个任务、
-- 一张结果图。
--
-- 但用户可以在顶部参数栏选「每卡出 4 张」，一张卡就该挂**四个**
-- 任务、四张结果图。硬塞进单值列的话，第 2..4 张图在队列和图库
-- 里都在，画布卡片上却永远看不见 —— 用户付了钱却以为没生成。
--
-- 所以这张表是「一张卡 → N 个结果」的**多值**关系：
--
--     card_id  哪张卡
--     task_id  哪个队列任务（生成中的那个还没有 image_id）
--     image_id 出来了的图（还没出来时是 NULL）
--     status   这一个结果自己的状态
--     slot     这张卡内部的第几张（1 起）
--
-- 卡片表上的 ``task_id`` / ``result_image_id`` **保留** —— 它们是
-- 「主结果」（第一个完成的），历史列表的计数和悬停预览还在用。
CREATE TABLE IF NOT EXISTS batch_canvas_card_results (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id    TEXT NOT NULL,
    task_id    TEXT DEFAULT '',
    image_id   INTEGER,
    status     TEXT DEFAULT 'generating',
    slot       INTEGER DEFAULT 0,
    error      TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_card_results_card
    ON batch_canvas_card_results(card_id, slot);

-- 按 ``task_id`` 查结果行。
--
-- 为什么需要：``record_card_result`` 按 ``task_id`` 幂等，前端每秒
-- 上报一次同一个任务 —— 没有索引的话每次都要扫这张卡的**全部**结果
-- 行（一张卡出 4 张图就是扫 4 行，卡片多了就是几百次比较）。
--
-- 复合索引 (``card_id, task_id``) 而不是单列的 —— 查的时候两个条件
-- 一起用，前导列用得上。
CREATE INDEX IF NOT EXISTS idx_card_results_card_task
    ON batch_canvas_card_results(card_id, task_id);

-- ── 批量生图画布的参考图池 ────────────────────────────────────────────
--
-- 池子必须**落库**：画布和图库助手是同一个工作区的两端，
-- 池子只活在浏览器内存的话，刷新一次两端就对不上了，
-- 「自动绑定」也就无从谈起。
CREATE TABLE IF NOT EXISTS batch_canvas_refs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    canvas_id    TEXT NOT NULL,
    slot         INTEGER DEFAULT 0,
    image_id     INTEGER NOT NULL,
    code         TEXT DEFAULT '',      -- REF_01 这种代号，提示词靠它对应
    category     TEXT DEFAULT '',      -- 主图 / A+图 …
    slot_type    TEXT DEFAULT 'ref',   -- fourView / person / mood / sellingPoint / ref
    label        TEXT DEFAULT '',
    -- 「group」在 SQLite 里是保留字 —— 列名用 group_index，
    -- 对外的 JSON 字段仍然叫 ``group``。
    group_index  INTEGER DEFAULT 0,    -- A+ 长版式的分组
    is_last_in_group INTEGER DEFAULT 0,
    selected     INTEGER DEFAULT 1,    -- 用户可以只勾一部分参与生成
    created_at   TEXT DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_batch_refs_canvas
    ON batch_canvas_refs(canvas_id, slot);
"""


class ImageDB:
    def __init__(self, db_path):
        self.db_path = db_path
        # One SQLite connection per thread.
        #
        # The chat panel runs a turn in a background thread while the HTTP
        # handler thread keeps serving requests -- and they both touch the
        # library. A single shared connection would interleave statements
        # and sqlite3 would raise "bad parameter or other API misuse".
        # WAL mode lets the connections coexist without blocking each other.
        self._local = threading.local()
        self._connections = []
        self._connections_lock = threading.Lock()
        conn = self.conn
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        # WAL 下的 ``synchronous=NORMAL`` 是业界标准配置：它省掉了每次
        # 事务提交时的 fsync，导入一批图能快好几倍。代价只是在**断电**
        # 的瞬间可能丢掉最后几个事务 —— 应用崩溃不会（WAL 本身还在）。
        # 功能语义完全不受影响。
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=5000")
        # 页面缓存放大到 20MB。默认的 2MB 装不下图库工作集，
        # 于是 GROUP BY / ORDER BY 这些查询反复把同样的页读进来读出去。
        conn.execute("PRAGMA cache_size=-20000")
        self._init_schema()

    @property
    def conn(self):
        """The calling thread's SQLite connection."""
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.db_path, check_same_thread=False)
            conn.execute("PRAGMA foreign_keys=ON")
            # 每个线程一条连接，所以这些 PRAGMA 要在**每条**连接上设，
            # 不能只在 __init__ 里设一次。journal_mode 是库的持久属性，
            # 一次就够；synchronous 和 cache_size 是连接级的。
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA busy_timeout=5000")
            conn.execute("PRAGMA cache_size=-20000")
            self._local.conn = conn
            with self._connections_lock:
                self._connections.append(conn)
        return conn

    def _init_schema(self):
        self.conn.executescript(SCHEMA)
        # Migration: add storage_mode if not exists
        try:
            self.conn.execute("ALTER TABLE images ADD COLUMN storage_mode TEXT DEFAULT 'reference' CHECK(storage_mode IN ('managed','reference'))")
        except sqlite3.OperationalError:
            pass  # column already exists
        # Migration: AI generation provenance on the image row. Older
        # libraries get the columns added here; a fresh library already has
        # them from the CREATE TABLE above.
        for statement in (
            "ALTER TABLE images ADD COLUMN gen_prompt TEXT DEFAULT ''",
            "ALTER TABLE images ADD COLUMN gen_model TEXT DEFAULT ''",
            "ALTER TABLE images ADD COLUMN gen_provider TEXT DEFAULT ''",
            "ALTER TABLE images ADD COLUMN gen_refs_json TEXT DEFAULT '[]'",
            "ALTER TABLE images ADD COLUMN gen_layers_json TEXT DEFAULT '[]'",
            "ALTER TABLE images ADD COLUMN hidden_in_gallery INTEGER DEFAULT 0",
            "ALTER TABLE images ADD COLUMN preview_cover_image_id INTEGER DEFAULT 0",
            "ALTER TABLE images ADD COLUMN pinned_at TEXT DEFAULT NULL",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass  # column already exists
        # 「置顶优先」排序索引必须在 pinned_at 列补齐之后再建：老库打开时
        # SCHEMA 先执行、补列迁移在后，索引若写进 SCHEMA 会在列不存在时
        # 直接报错导致整个库打不开。放在这里，CREATE INDEX IF NOT EXISTS
        # 对新库和老库都是幂等的。
        try:
            self.conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_images_pinned_sort "
                "ON images(pinned_at DESC, imported_at DESC, id DESC)"
            )
        except sqlite3.OperationalError:
            pass
        # Migration: OpenTu 1.1.29 provider profile fields.
        for statement in (
            "ALTER TABLE providers ADD COLUMN image_api_compatibility TEXT DEFAULT 'auto'",
            "ALTER TABLE providers ADD COLUMN provider_group TEXT DEFAULT ''",
            "ALTER TABLE providers ADD COLUMN endpoint_urls_json TEXT DEFAULT '[]'",
            "ALTER TABLE providers ADD COLUMN endpoint_mode TEXT DEFAULT 'auto'",
            # The optional proxy of a provider. Magpie does NOT read the
            # system proxy variables (a VPN or Clash installs them and
            # they stall the multi-megabyte reference uploads) — the proxy
            # is used only when the user configured one here.
            "ALTER TABLE providers ADD COLUMN proxy_url TEXT DEFAULT ''",
            # OpenTu 1.1.29 task-queue parity columns. The CREATE TABLE above
            # already declares them, so a fresh library needs no migration —
            # these statements only upgrade a library created by an older build.
            "ALTER TABLE tasks ADD COLUMN workflow_id TEXT DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN workflow_step_id TEXT DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN batch_id TEXT DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN batch_index INTEGER DEFAULT 0",
            "ALTER TABLE tasks ADD COLUMN batch_total INTEGER DEFAULT 0",
            "ALTER TABLE tasks ADD COLUMN global_index INTEGER DEFAULT 0",
            "ALTER TABLE tasks ADD COLUMN remote_id TEXT DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN error_code TEXT DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN execution_token TEXT DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN error_details_json TEXT DEFAULT ''",
            # The submission request id — the ``X-Request-Id`` of the
            # request, used by the result recovery.
            "ALTER TABLE tasks ADD COLUMN request_id TEXT DEFAULT ''",
            # The proxy mode of a channel: ``off`` (a direct connection),
            # ``system`` (read the system proxy variables) or ``custom``
            # (the address in ``proxy_url``).
            "ALTER TABLE providers ADD COLUMN proxy_mode TEXT DEFAULT ''",
            # The OpenTu 「保留原图」 switch: with it on, a reference image
            # travels uncompressed.
            "ALTER TABLE providers ADD COLUMN keep_original_image INTEGER DEFAULT 0",
            "ALTER TABLE provider_presets ADD COLUMN segment_route TEXT DEFAULT ''",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass  # column already exists
        # Index the linkage columns — the queue queries them on every list.
        for statement in (
            "CREATE INDEX IF NOT EXISTS idx_tasks_workflow ON tasks(workflow_id)",
            "CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id)",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass
        # 计数表是**由触发器维护**的，所以老库里已有的任务不会被触发器
        # 数到 —— 得先按现状填一次。
        #
        # 填完之后，触发器负责之后的每一次增删改。``_resync_task_counts``
        # 也会在计数表和实际行数对不上时把它重建一遍，所以哪怕老库的
        # 触发器是这次才建的，数字也是对的。
        self._resync_task_counts()
        # Migration: 对话轮次。流式对话需要区分「一轮」与「一条消息」——
        # 一轮里包含用户消息、助手消息、以及若干工具调用。
        for statement in (
            "ALTER TABLE chat_messages ADD COLUMN turn_id TEXT DEFAULT ''",
            "ALTER TABLE chat_messages ADD COLUMN seq INTEGER DEFAULT 0",
            "ALTER TABLE chat_messages ADD COLUMN reasoning_text TEXT DEFAULT ''",
            "ALTER TABLE chat_messages ADD COLUMN assets_json TEXT DEFAULT '[]'",
            "ALTER TABLE chat_messages ADD COLUMN status TEXT DEFAULT 'completed'",
            "ALTER TABLE chat_messages ADD COLUMN submission_id TEXT DEFAULT ''",
            # 失败原因。错误文案不能塞进 content —— 那是正文，
            # 塞进去会被下一轮当成助手说过的话回放给模型。
            "ALTER TABLE chat_messages ADD COLUMN error TEXT DEFAULT ''",
            "ALTER TABLE chat_messages ADD COLUMN error_kind TEXT DEFAULT ''",
            "ALTER TABLE chat_messages ADD COLUMN error_retryable INTEGER DEFAULT 0",
            # 提交指纹。同一个 submission_id 若内容摘要不同，说明客户端
            # 把 id 用在了另一项请求上 —— 要报冲突，不能当成重复吞掉。
            # 对齐 99AI chat-turn-persistence.service.ts:734 的
            # findDuplicateTurn。
            "ALTER TABLE chat_messages ADD COLUMN submission_fp TEXT DEFAULT ''",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass  # column already exists
        # Migration: 会话所属画布（画布文本生成的历史列表按此过滤）。
        for statement in (
            "ALTER TABLE chat_sessions ADD COLUMN canvas_id TEXT DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS idx_chat_sessions_canvas "
            "ON chat_sessions(canvas_id, updated_at DESC)",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass  # column / index already exists
        # 轮次表。一轮 = 用户消息 + 助手消息 + 工具轨迹。
        try:
            self.conn.execute(
                "CREATE TABLE IF NOT EXISTS chat_turns ("
                " turn_id TEXT PRIMARY KEY,"
                " session_id TEXT NOT NULL,"
                " user_message_id INTEGER,"
                " assistant_message_id INTEGER,"
                " status TEXT DEFAULT 'running',"
                " created_at TEXT,"
                " finished_at TEXT,"
                " tool_rounds_json TEXT DEFAULT '[]',"
                " parent_turn_id TEXT DEFAULT '',"
                " input_tokens INTEGER DEFAULT 0,"
                " output_tokens INTEGER DEFAULT 0,"
                " total_tokens INTEGER DEFAULT 0,"
                " stop_reason TEXT DEFAULT '')"
            )
            self.conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_chat_turns_session "
                "ON chat_turns(session_id, created_at)"
            )
        except sqlite3.OperationalError:
            pass
        # 老库补列：父轮次（编辑重发/分支）、token 用量、终止原因。
        for statement in (
            "ALTER TABLE chat_turns ADD COLUMN parent_turn_id TEXT DEFAULT ''",
            "ALTER TABLE chat_turns ADD COLUMN input_tokens INTEGER DEFAULT 0",
            "ALTER TABLE chat_turns ADD COLUMN output_tokens INTEGER DEFAULT 0",
            "ALTER TABLE chat_turns ADD COLUMN total_tokens INTEGER DEFAULT 0",
            # 终止原因要单独存 —— ``status`` 是派生状态（length /
            # max_rounds / loop_detected …），但提示语需要精确的
            # 原因（output_limit / ping_pong / malformed …）。
            "ALTER TABLE chat_turns ADD COLUMN stop_reason TEXT DEFAULT ''",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass  # column already exists
        # 幂等提交：同一次提交不会落两条消息。空 submission_id 不参与去重。
        try:
            self.conn.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_submission "
                "ON chat_messages(session_id, submission_id) "
                "WHERE submission_id != ''"
            )
        except sqlite3.OperationalError:
            pass
        # Migration: drop the obsolete `max_image_count` column.
        #
        # The reference-image ceiling is not a user setting — OpenTu infers it
        # from the interface binding (``provider-routing/binding-inference.ts``)
        # and reads it off the binding metadata. A library created by an older
        # build still carries the column; SQLite can drop it directly.
        try:
            self.conn.execute("ALTER TABLE providers DROP COLUMN max_image_count")
        except sqlite3.OperationalError:
            pass  # column already gone (or the engine refuses to drop it)
        # Migration: 技能的展示元数据。
        #
        # 「创建 Skill」表单里除了名称和正文，还有场景、用法、类型和封面。
        # 这些字段描述的是技能「怎么用」，SKILL.md 装不下（它是给模型读
        # 的），所以放数据库里，由技能面板和创建表单展示。
        for statement in (
            "ALTER TABLE skills ADD COLUMN scenario TEXT DEFAULT ''",
            "ALTER TABLE skills ADD COLUMN usage TEXT DEFAULT ''",
            "ALTER TABLE skills ADD COLUMN output TEXT DEFAULT ''",
            "ALTER TABLE skills ADD COLUMN kind TEXT DEFAULT ''",
            "ALTER TABLE skills ADD COLUMN cover TEXT DEFAULT ''",
            "ALTER TABLE skills ADD COLUMN favorite INTEGER DEFAULT 0",
            # 中文显示名：目录名保持英文，显示名可以是中文。
            "ALTER TABLE skills ADD COLUMN display_name TEXT DEFAULT ''",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass  # column already exists
        # Migration: 项目归档。
        #
        # 归档把项目从左侧「进行中」列表里收起来，但图片本身不动，
        # 随时可以恢复。老库在这里补上两列。
        for statement in (
            "ALTER TABLE folders ADD COLUMN archived INTEGER DEFAULT 0",
            "ALTER TABLE folders ADD COLUMN archived_at TEXT",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass  # column already exists
        # Migration: the prompt library.
        #
        # The CREATE TABLE above already declares it, so a fresh library
        # needs no migration — this only upgrades a library created by an
        # older build, so the prompt history and the favorites survive the
        # upgrade instead of vanishing with the browser's localStorage.
        try:
            self.conn.execute(
                "CREATE TABLE IF NOT EXISTS prompts ("
                " id TEXT PRIMARY KEY,"
                " content TEXT NOT NULL,"
                " title TEXT DEFAULT '',"
                " category TEXT DEFAULT 'image',"
                " favorite INTEGER DEFAULT 0,"
                " pinned INTEGER DEFAULT 0,"
                " cover_image_id INTEGER REFERENCES images(id),"
                " created_at TEXT DEFAULT (datetime('now','localtime'),"
                " updated_at TEXT)"
            )
            self.conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_prompts_created ON prompts(created_at)"
            )
            self.conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_prompts_favorite ON prompts(favorite)"
            )
        except sqlite3.OperationalError:
            pass
        # Migration: the prompt scheme's title and cover.
        #
        # A saved scheme carries a name and a cover thumbnail on top of its
        # wording. A library created by an older build has neither column —
        # the ALTERs add them, and the default keeps the existing rows intact.
        #
        # The three picture columns came later still: the panel lays the
        # pictures out one big + one or two small, so the originals have to
        # be kept apart — the cover is only their stitched result.
        for statement in (
            "ALTER TABLE prompts ADD COLUMN title TEXT DEFAULT ''",
            "ALTER TABLE prompts ADD COLUMN cover_image_id INTEGER",
            "ALTER TABLE prompts ADD COLUMN ref1_image_id INTEGER",
            "ALTER TABLE prompts ADD COLUMN ref2_image_id INTEGER",
            "ALTER TABLE prompts ADD COLUMN gen_image_id INTEGER",
            # 归档 —— 和项目文件夹的归档一样：只影响它在侧边栏里的
            # 可见性，内容本身不动。
            "ALTER TABLE prompts ADD COLUMN archived INTEGER DEFAULT 0",
            "ALTER TABLE prompts ADD COLUMN archived_at TEXT",
            # 卡片自己拥有的图片（JSON 数组）。删卡片时只删这些 ——
            # 用户从项目图库里挑来的参考图不该跟着卡片一起消失。
            "ALTER TABLE prompts ADD COLUMN own_images TEXT DEFAULT '[]'",
            # 指令四模块池图（JSON [{imageId, slotType}]）。
            "ALTER TABLE prompts ADD COLUMN pool_images TEXT DEFAULT '[]'",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass  # column already exists
        # Migration: the style library (StyleKit).
        #
        # The CREATE TABLE above already declares it for a fresh library;
        # this upgrades a library created by an older build. The table is
        # brand new, so IF NOT EXISTS is the whole migration.
        try:
            self.conn.execute(
                "CREATE TABLE IF NOT EXISTS style_kits ("
                " id TEXT PRIMARY KEY,"
                " slug TEXT,"
                " name TEXT NOT NULL UNIQUE,"
                " category TEXT DEFAULT '商业棚拍',"
                " version TEXT DEFAULT 'v1.0',"
                " description TEXT DEFAULT '',"
                " references_json TEXT DEFAULT '[]',"
                " adaptive_layout_json TEXT DEFAULT '{}',"
                " guidelines_json TEXT DEFAULT '{}',"
                " colors_json TEXT DEFAULT '[]',"
                " typography_json TEXT DEFAULT '{}',"
                " avoid_rules TEXT DEFAULT '',"
                " lock_profile_json TEXT DEFAULT '{}',"
                " output_options_json TEXT DEFAULT '{}',"
                " api_defaults_json TEXT DEFAULT '{}',"
                " own_images TEXT DEFAULT '[]',"
                " favorite INTEGER DEFAULT 0,"
                " pinned INTEGER DEFAULT 0,"
                " archived INTEGER DEFAULT 0,"
                " archived_at TEXT,"
                " usage_count INTEGER DEFAULT 0,"
                " created_at TEXT DEFAULT (datetime('now','localtime')),"
                " updated_at TEXT)"
            )
            self.conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_styles_created ON style_kits(created_at)"
            )
            self.conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_styles_name ON style_kits(name)"
            )
        except sqlite3.OperationalError:
            pass
        # Migration: 批量生图画布。
        #
        # 画布与卡片在 SCHEMA 里已经声明过了，所以新库不需要迁移 ——
        # 这一段只把老库升级上来，让已有的图库不用重建。
        for statement in (
            "CREATE TABLE IF NOT EXISTS batch_canvases ("
            " id TEXT PRIMARY KEY,"
            " name TEXT DEFAULT '',"
            " folder_id INTEGER,"
            " created_at TEXT DEFAULT (datetime('now','localtime')),"
            " updated_at TEXT DEFAULT (datetime('now','localtime')))",
            "CREATE TABLE IF NOT EXISTS batch_canvas_cards ("
            " id TEXT PRIMARY KEY,"
            " canvas_id TEXT NOT NULL,"
            " slot INTEGER DEFAULT 0,"
            " title TEXT DEFAULT '',"
            " prompt TEXT DEFAULT '',"
            " model TEXT DEFAULT '',"
            " params_json TEXT DEFAULT '{}',"
            " overrides_json TEXT DEFAULT '{}',"
            " main_image_id INTEGER,"
            " ref_image_id INTEGER,"
            " task_id TEXT DEFAULT '',"
            " status TEXT DEFAULT 'ready',"
            " created_at TEXT DEFAULT (datetime('now','localtime')))",
            "CREATE INDEX IF NOT EXISTS idx_batch_cards_canvas"
            " ON batch_canvas_cards(canvas_id, slot)",
            # 画布级的生成参数。画布自己的一列。
            "ALTER TABLE batch_canvases ADD COLUMN params_json TEXT DEFAULT '{}'",
            # 基准主图挂在画布上 —— 一张画布只有一个基准主图。
            "ALTER TABLE batch_canvases ADD COLUMN main_image_id INTEGER",
            # 出图后的结果图挂在卡片上 —— 刷新页面缩略图不丢。
            # 参考图池：画布与助手共用同一份。
            "CREATE TABLE IF NOT EXISTS batch_canvas_refs ("
            " id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " canvas_id TEXT NOT NULL,"
            " slot INTEGER DEFAULT 0,"
            " image_id INTEGER NOT NULL,"
            " code TEXT DEFAULT '',"
            " category TEXT DEFAULT '',"
            " slot_type TEXT DEFAULT 'ref',"
            " label TEXT DEFAULT '',"
            " group_index INTEGER DEFAULT 0,"
            " is_last_in_group INTEGER DEFAULT 0,"
            " selected INTEGER DEFAULT 1,"
            " created_at TEXT DEFAULT (datetime('now','localtime')))",
            "CREATE INDEX IF NOT EXISTS idx_batch_refs_canvas"
            " ON batch_canvas_refs(canvas_id, slot)",
            # 索引 —— 老库也得补上，不然它们每次查询都在全表扫描。
            "CREATE INDEX IF NOT EXISTS idx_card_results_card_task"
            " ON batch_canvas_card_results(card_id, task_id)",
            "CREATE INDEX IF NOT EXISTS idx_batch_canvases_updated"
            " ON batch_canvases(updated_at DESC, created_at DESC)",
            # 画布的「文本生成」持续对话绑定。
            "ALTER TABLE batch_canvases ADD COLUMN chat_session_id TEXT DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS idx_batch_canvases_chat_session"
            " ON batch_canvases(chat_session_id)",
        ):
            try:
                self.conn.execute(statement)
            except sqlite3.OperationalError:
                pass
        # 卡片的结果图是另一张表上的列 —— 单独一条迁移。
        try:
            self.conn.execute(
                "ALTER TABLE batch_canvas_cards ADD COLUMN result_image_id INTEGER")
        except sqlite3.OperationalError:
            pass
        # 旧库的参考图池没有 slot_type —— 单独补列，旧行归为兼容 ref。
        try:
            self.conn.execute(
                "ALTER TABLE batch_canvas_refs ADD COLUMN slot_type TEXT DEFAULT 'ref'")
        except sqlite3.OperationalError:
            pass
        # 卡片上的「用户显式改过什么」—— 单独一条迁移。
        #
        # 老卡片没有这一列，于是它们一律继承画布顶部的默认值 ——
        # 这正是我们要的：建卡时的旧快照不该比用户后来的选择更权威。
        try:
            self.conn.execute(
                "ALTER TABLE batch_canvas_cards "
                "ADD COLUMN overrides_json TEXT DEFAULT '{}'")
        except sqlite3.OperationalError:
            pass
        # 画布上的**全局提示词** —— 单独一条迁移。
        #
        # 为什么不能塞进 ``params_json``：那份参数表会被
        # ``batch_canvas.merge_card_params`` 整个发给上游模型 ——
        # 里面多一个 ``globalPrompt`` 键，就等于每次生图都多带一句
        # 莫名其妙的话。提示词不是「生成参数」，它得有自己的位置。
        try:
            self.conn.execute(
                "ALTER TABLE batch_canvases "
                "ADD COLUMN global_prompt TEXT DEFAULT ''")
        except sqlite3.OperationalError:
            pass
        # 全局提示词**有没有已经套用到卡片上**。
        #
        # 这是一个标记，不是数据：用户改了全局提示词之后，这里就变成
        # 「脏」了，界面提示「还没套用」。有了它，用户一眼能看出
        # 「下面那些卡片用的还是旧的那版」。
        try:
            self.conn.execute(
                "ALTER TABLE batch_canvases "
                "ADD COLUMN global_prompt_applied TEXT DEFAULT ''")
        except sqlite3.OperationalError:
            pass
        # 卡片上「已经带了哪一版全局提示词」—— 单独一条迁移。
        #
        # 它让「重复点应用」是幂等的：卡片上的那段会被**替换**掉，
        # 不是接着往后追加 —— 否则点三次就变成三段重复的话。
        try:
            self.conn.execute(
                "ALTER TABLE batch_canvas_cards "
                "ADD COLUMN global_prompt TEXT DEFAULT ''")
        except sqlite3.OperationalError:
            pass
        # 卡片「被单独微调过」的标记 —— 单独一条迁移。
        #
        # 有了它，界面才能区分两种卡片：
        #
        #   * ``detached = 0`` —— 跟随全局。顶部的全局提示词一改，
        #     这张卡自动跟上（这才是「全局」该有的样子）。
        #   * ``detached = 1`` —— 已独立微调。用户在这张卡上亲手改过
        #     提示词，全局同步**不再碰它**，免得把用户的心血冲掉。
        #
        # 老卡片一律是 0 —— 它们从来没被「单独微调过」，跟着全局
        # 才是它们应有的状态。
        try:
            self.conn.execute(
                "ALTER TABLE batch_canvas_cards "
                "ADD COLUMN detached INTEGER DEFAULT 0")
        except sqlite3.OperationalError:
            pass
        try:
            self.conn.execute(
                "ALTER TABLE batch_canvas_card_results "
                "ADD COLUMN error TEXT DEFAULT ''")
        except sqlite3.OperationalError:
            pass
        self.conn.commit()
        # Migration: drop the inline media from the stored task results.
        #
        # A generation task used to keep the whole upstream answer on its
        # row — including the inline base64 picture, which is tens of
        # megabytes. A library with a few hundred pictures grew to half a
        # gigabyte, and ``GET /api/tasks`` answered with 537 MB of JSON,
        # which crashed the browser (a grey page and a disconnected
        # DevTools). The picture already lives in the library, so the bytes
        # on the row are redundant.
        #
        # The rewrite runs once: a flag in ``meta`` remembers that the
        # library has been cleaned, so the startup stays cheap.
        self._shrink_task_results()
        # Seed the built-in 「默认方案」 model preset (no-op when present).
        self.seed_default_preset()

    def _shrink_task_results(self):
        """Rewrite the task rows without their inline media.

        The flag in ``meta`` makes it a one-time operation — the rows are
        rewritten in place, so the freed pages are reused by SQLite rather
        than returned to the filesystem. The file only shrinks when the
        ``VACUUM`` in ``compact_task_results`` is run.
        """
        if self.get_setting("tasks_results_shrunk") == "1":
            return 0
        try:
            rows = self.conn.execute(
                "SELECT id, result_json FROM tasks "
                "WHERE length(result_json) > 65536"
            ).fetchall()
        except sqlite3.OperationalError:
            return 0

        rewritten = 0
        for task_id, result_json in rows:
            cleaned = task_result.sanitize_result_json(result_json)
            if cleaned is None or cleaned == result_json:
                continue
            try:
                self.conn.execute(
                    "UPDATE tasks SET result_json=? WHERE id=?", (cleaned, task_id))
                rewritten += 1
            except sqlite3.OperationalError:
                pass
        self.conn.commit()
        self.set_setting("tasks_results_shrunk", "1")
        return rewritten

    def compact_task_results(self):
        """Return the space of the stripped rows to the filesystem.

        Rewriting a row frees its pages for reuse, but the file keeps its
        size until it is vacuumed. This is what actually shrinks the
        library database after the inline media was removed.

        ``VACUUM`` cannot run inside a transaction, so the pending work is
        committed first. It also cannot run while another statement is
        active — the call is made at startup, before the server serves
        anything.
        """
        try:
            self.conn.commit()
            self.conn.isolation_level = None
            self.conn.execute("VACUUM")
            self.conn.isolation_level = ""
        except sqlite3.OperationalError:
            try:
                self.conn.isolation_level = ""
            except sqlite3.Error:
                pass
            return False
        return True

    def close(self):
        with self._connections_lock:
            connections = list(self._connections)
            self._connections.clear()
        for conn in connections:
            try:
                conn.close()
            except Exception:
                pass
        self._local = threading.local()

    # ── Image Import ────────────────────────────────────────────────────────

    def import_image(self, filepath, folder_id=None, mode="managed", write_lock=None):
        """Import a single image. mode='managed' copies to library, 'reference' tracks in place.

        ``write_lock`` is an optional lock that is held **only** while the
        database is being written. The expensive parts — reading the file
        for the md5, decoding it, computing the hashes — happen outside
        the lock, so two imports that run at the same time do not have to
        wait for each other's file I/O.
        """
        filepath = os.path.abspath(filepath)
        if not os.path.isfile(filepath):
            return None

        ext = os.path.splitext(filepath)[1].lower()

        # For managed mode: copy to library
        if mode == "managed":
            lib_dir = os.path.join(os.path.dirname(self.db_path), "images")
            os.makedirs(lib_dir, exist_ok=True)
            # 一次读取，同时算 md5 **和**拷贝文件。
            #
            # 旧写法读了两遍：先 ``_md5`` 读一遍，再 ``copy2`` 读一遍。
            # 哈希那一遍是导入里最贵的一步（实测占 58%），而它读的
            # 字节和拷贝读的字节是同一批 —— 一次读完就够了。
            md5_hash, temp_path = _copy_and_hash_atomically(filepath, lib_dir, ext)
            dest = os.path.join(lib_dir, f"{md5_hash}{ext}")
            if os.path.exists(dest):
                # 同一张图已经在库里了 —— 刚拷的那份是多余的。
                try:
                    os.remove(temp_path)
                except OSError:
                    pass
            else:
                # The copy goes to a **temporary name** and is then moved
                # into place. A direct ``copy2`` leaves a half-written
                # file behind when it is interrupted — and the next
                # import sees it as "already there" (the ``exists``
                # check above) and skips the picture entirely.
                os.replace(temp_path, dest)
            stored_path = dest
        else:
            md5_hash = self._md5(filepath)
            stored_path = filepath

        # Check if already imported (by stored path)
        #
        # The check comes **after** the copy on purpose: the copy is
        # idempotent (the same content has the same md5, so it is the
        # same destination), and checking first left a TOCTOU window in
        # which two concurrent imports of the same picture both saw
        # "not there" and both inserted a row.
        existing = self.conn.execute(
            "SELECT id FROM images WHERE filepath=?", (stored_path,)
        ).fetchone()
        if existing:
            return existing[0]

        if ext == ".svg":
            if write_lock is None:
                return self._import_svg(filepath, stored_path, md5_hash, folder_id, mode)
            with write_lock:
                return self._import_svg(filepath, stored_path, md5_hash, folder_id, mode)

        try:
            # The picture is opened **with** a context manager — the old
            # code left the handle open, so every imported picture leaked
            # one file handle. A large import ran out of handles.
            with Image.open(filepath) as img:
                stat = os.stat(filepath)

                ph = str(imagehash.phash(img))
                dh = str(imagehash.dhash(img))

                dom_color, palette = self._extract_colors(img)

                created_at = None
                try:
                    exif = img._getexif()
                    if exif:
                        for tag_id, value in exif.items():
                            tag = ExifTags.TAGS.get(tag_id, tag_id)
                            if tag == 'DateTimeOriginal':
                                created_at = value
                                break
                except Exception:
                    pass

                # 只有写库这一小段需要串行。
                #
                # 旧代码把**整个** import_image 都锁住了 —— md5 的全文件
                # 读取、文件拷贝、PIL 解码、phash、EXIF 重写，全在锁里。
                # 于是两个并发的导入作业完全串行：一个在算哈希的时候，
                # 另一个在干等着。
                #
                # 现在锁只盖住 INSERT + COMMIT。解码和哈希都在锁外，
                # 导入之间可以真正并行。
                def insert():
                    return self.conn.execute(
                        """INSERT INTO images
                           (filepath, filename, file_size, width, height, format,
                            md5, phash, dhash, dominant_color, palette,
                            folder_id, storage_mode, created_at, modified_at)
                           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                        (
                            stored_path,
                            os.path.basename(filepath),
                            stat.st_size,
                            img.width,
                            img.height,
                            img.format or ext.lstrip('.').upper(),
                            md5_hash,
                            ph, dh,
                            dom_color,
                            json.dumps(palette),
                            folder_id,
                            mode,
                            created_at,
                            datetime.fromtimestamp(stat.st_mtime).isoformat(),
                        ),
                    )
                if write_lock is None:
                    cursor = insert()
                    self.conn.commit()
                else:
                    with write_lock:
                        cursor = insert()
                        self.conn.commit()
            img_id = cursor.lastrowid
            self.embed_metadata(img_id)
            return img_id
        except Exception as e:
            # Never let a console encoding error mask the real failure — a
            # GBK console would raise UnicodeEncodeError on the emoji below
            # and hide why the image was skipped.
            print(f"  Skipped {filepath}: {e}")
            return None

    def _precompute_image(self, filepath):
        """The expensive, side-effect-free part of an import.

        Everything here is pure computation on the file: the perceptual
        hashes, the color palette and the EXIF date. None of it touches
        the database or writes anything, so it can run on a worker thread
        while another worker is busy with the same work for a different
        file.

        The md5 is deliberately **not** computed here: the copy into the
        library reads the file anyway, and the copy and the hash share
        that one read (see ``_copy_and_hash_atomically``). Hashing it
        here as well would read the file a third time.

        Returns a dict, or ``None`` when the file cannot be read (the
        caller then falls back to the ordinary single-file path, which
        reports the failure the way it always did).
        """
        try:
            stat = os.stat(filepath)
            with Image.open(filepath) as img:
                ph = str(imagehash.phash(img))
                dh = str(imagehash.dhash(img))
                dom_color, palette = self._extract_colors(img)
                created_at = None
                try:
                    exif = img._getexif()
                    if exif:
                        for tag_id, value in exif.items():
                            tag = ExifTags.TAGS.get(tag_id, tag_id)
                            if tag == 'DateTimeOriginal':
                                created_at = value
                                break
                except Exception:
                    pass
                return {
                    "md5": None,
                    "file_size": stat.st_size,
                    "width": img.width,
                    "height": img.height,
                    "format": img.format or os.path.splitext(filepath)[1].lstrip('.').upper(),
                    "phash": ph,
                    "dhash": dh,
                    "dominant_color": dom_color,
                    "palette": json.dumps(palette),
                    "created_at": created_at,
                    "modified_at": datetime.fromtimestamp(stat.st_mtime).isoformat(),
                }
        except Exception:
            return None

    def _import_precomputed(self, filepath, precomputed, folder_id, mode):
        """Store a picture whose metadata was already computed.

        Same result as ``import_image`` — the row, the file in the
        library, and the metadata — but the expensive part (decode,
        hashes, palette) was done by the caller, possibly in parallel.
        """
        ext = os.path.splitext(filepath)[1].lower()

        if mode == "managed":
            lib_dir = os.path.join(os.path.dirname(self.db_path), "images")
            os.makedirs(lib_dir, exist_ok=True)
            # 一次读取，同时算 md5 **和**拷贝文件。
            md5_hash, temp_path = _copy_and_hash_atomically(filepath, lib_dir, ext)
            dest = os.path.join(lib_dir, f"{md5_hash}{ext}")
            if os.path.exists(dest):
                try:
                    os.remove(temp_path)
                except OSError:
                    pass
            else:
                os.replace(temp_path, dest)
            stored_path = dest
        else:
            md5_hash = self._md5(filepath)
            stored_path = filepath

        existing = self.conn.execute(
            "SELECT id FROM images WHERE filepath=?", (stored_path,)
        ).fetchone()
        if existing:
            return existing[0]

        if ext == ".svg":
            return self._import_svg(filepath, stored_path, md5_hash, folder_id, mode)

        try:
            cursor = self.conn.execute(
                """INSERT INTO images
                   (filepath, filename, file_size, width, height, format,
                    md5, phash, dhash, dominant_color, palette,
                    folder_id, storage_mode, created_at, modified_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    stored_path,
                    os.path.basename(filepath),
                    precomputed["file_size"],
                    precomputed["width"],
                    precomputed["height"],
                    precomputed["format"],
                    md5_hash,
                    precomputed["phash"],
                    precomputed["dhash"],
                    precomputed["dominant_color"],
                    precomputed["palette"],
                    folder_id,
                    mode,
                    precomputed["created_at"],
                    precomputed["modified_at"],
                ),
            )
            self.conn.commit()
            img_id = cursor.lastrowid
            self.embed_metadata(img_id)
            return img_id
        except Exception as e:
            print(f"  Skipped {filepath}: {e}")
            return None

    def _import_svg(self, filepath, stored_path, md5_hash, folder_id, mode):
        stat = os.stat(filepath)
        width, height = self._svg_dimensions(filepath)
        cursor = self.conn.execute(
            """INSERT INTO images
               (filepath, filename, file_size, width, height, format,
                md5, phash, dhash, dominant_color, palette,
                folder_id, storage_mode, created_at, modified_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                stored_path,
                os.path.basename(filepath),
                stat.st_size,
                width,
                height,
                "SVG",
                md5_hash,
                None,
                None,
                None,
                json.dumps([]),
                folder_id,
                mode,
                None,
                datetime.fromtimestamp(stat.st_mtime).isoformat(),
            ),
        )
        self.conn.commit()
        return cursor.lastrowid

    def _svg_dimensions(self, filepath):
        try:
            root = ET.parse(filepath).getroot()
        except Exception:
            return None, None

        width = self._svg_length(root.attrib.get("width"))
        height = self._svg_length(root.attrib.get("height"))
        if width and height:
            return width, height

        view_box = root.attrib.get("viewBox") or root.attrib.get("viewbox")
        if view_box:
            parts = re.split(r"[\s,]+", view_box.strip())
            if len(parts) == 4:
                try:
                    box_width = int(round(float(parts[2])))
                    box_height = int(round(float(parts[3])))
                except ValueError:
                    return width, height
                # Only **one** of the two dimensions is known: the other
                # one is derived from the viewBox ratio. The old code
                # returned the known one and ``None`` for the other, so
                # the picture was stored with a missing dimension — and
                # every layout that uses it (the thumbnail, the masonry
                # grid) had to guess the aspect ratio.
                if width and not height and box_width:
                    return width, max(1, int(round(width * box_height / box_width)))
                if height and not width and box_height:
                    return max(1, int(round(height * box_width / box_height))), height
                if not width and not height:
                    return box_width, box_height
                return width or box_width, height or box_height
        return width, height

    @staticmethod
    def _svg_length(value):
        if not value:
            return None
        match = re.match(r"^\s*([0-9]*\.?[0-9]+)", str(value))
        if not match:
            return None
        return int(round(float(match.group(1))))

    def import_directory(self, directory, recursive=True, folder_id=None, mode="managed"):
        directory = os.path.abspath(directory)
        extensions = {'.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp',
                      '.tiff', '.tif', '.svg', '.ico', '.heic', '.heif',
                      '.avif', '.psd', '.ai', '.eps', '.raw', '.cr2', '.nef'}

        imported, skipped = 0, 0
        for root, dirs, files in os.walk(directory):
            candidates = []
            for f in files:
                ext = os.path.splitext(f)[1].lower()
                if ext in extensions:
                    candidates.append(os.path.join(root, f))
            imported_here, skipped_here = self._import_files(candidates, folder_id, mode)
            imported += imported_here
            skipped += skipped_here
            if not recursive:
                break
        return imported, skipped

    def _import_files(self, paths, folder_id, mode):
        """Import a batch of files, computing the metadata in parallel.

        The old code imported the files one after another, and every single
        one of them spent its time on the same kind of work: reading the
        file for the md5, decoding it, computing two perceptual hashes and
        extracting the palette. That is pure CPU on the file — nothing in it
        touches the database, so there is no reason to do it one at a time.

        The expensive part now runs on a small thread pool (the GIL is
        released during the file reads and during Pillow's decode), and the
        database writes stay on this thread, one after another — so the
        order of the rows and the transaction semantics are exactly what
        they were.

        A file that cannot be read falls back to the ordinary single-file
        path, which reports the failure the way it always did.
        """
        if not paths:
            return 0, 0

        # A handful of files is not worth the pool's overhead.
        if len(paths) < 4:
            imported = skipped = 0
            for path in paths:
                if self.import_image(path, folder_id, mode):
                    imported += 1
                else:
                    skipped += 1
            return imported, skipped

        workers = min(8, (os.cpu_count() or 4) * 2, len(paths))
        try:
            from concurrent.futures import ThreadPoolExecutor
        except ImportError:  # pragma: no cover - Python always has it
            workers = 0

        computed = {}
        if workers:
            with ThreadPoolExecutor(max_workers=workers,
                                    thread_name_prefix="magpie-import") as pool:
                for path, precomputed in zip(paths, pool.map(
                        self._precompute_image, paths)):
                    computed[path] = precomputed
        else:
            for path in paths:
                computed[path] = self._precompute_image(path)

        imported = skipped = 0
        for path in paths:
            precomputed = computed.get(path)
            if precomputed is None:
                # The parallel pass could not read it — let the ordinary
                # path report the failure (and try again on its own).
                result = self.import_image(path, folder_id, mode)
            else:
                result = self._import_precomputed(path, precomputed, folder_id, mode)
            if result:
                imported += 1
            else:
                skipped += 1
        return imported, skipped

    # ── Metadata Embedding ──────────────────────────────────────────────────

    def embed_metadata(self, image_id):
        """Write tags, rating, and notes into the image's EXIF metadata.
        Everything goes into ImageDescription so macOS Preview/Quick Look shows it.
        Also writes XPKeywords and Rating for Windows compatibility.

        Returns ``True`` when the file was rewritten, ``False`` when
        nothing had to be done (or when the picture cannot carry
        metadata). A **failure** is reported instead of being swallowed:
        the old code ended in ``except Exception: pass``, so a failed
        write looked like a successful one and the caller never learned
        that the file on disk and the database had drifted apart.
        """
        row = self.conn.execute(
            "SELECT filepath, rating, note FROM images WHERE id=?", (image_id,)
        ).fetchone()
        if not row:
            return False
        filepath, rating, note = row
        if not os.path.exists(filepath):
            return False
        # Only embed for managed images (copies), never modify original referenced files
        mode = self.conn.execute("SELECT storage_mode FROM images WHERE id=?", (image_id,)).fetchone()
        if mode and mode[0] == 'reference':
            return False
        tags = self.get_tags(image_id)

        # Append folder name as a virtual tag
        folder_row = self.conn.execute(
            "SELECT f.name FROM folders f JOIN images i ON i.folder_id=f.id WHERE i.id=?",
            (image_id,)
        ).fetchone()
        if folder_row and folder_row[0]:
            folder_name = folder_row[0]
            if folder_name not in tags:
                tags = list(tags) + [folder_name]

        # Build a human-readable description string
        parts = []
        if tags:
            parts.append("Tags: " + ", ".join(tags))
        if rating > 0:
            parts.append("Rating: " + ("★" * rating))
        if note:
            parts.append("Note: " + note)
        description = " | ".join(parts) if parts else ""

        # 什么都没有可写的时候，别去碰这个文件。
        #
        # 导入一张新图时就会调一次 embed_metadata，而那一刻图片还没有
        # 标签、没有评分、没有备注 —— description 是空的。于是旧代码
        # 照样做了一次**完整的解码 + EXIF 解析 + 全图重新编码 + 原子
        # 替换**，就为了往文件里写一个空的 ImageDescription。
        #
        # 批量导入 1 万张图，这一段是纯浪费：一次多余的全图重编码。
        #
        # 跳过它是**等价**的 —— 文件最后的内容和「写一个空描述串」
        # 是一样的（EXIF 里多一个空字符串而已，没有人会读它），而且
        # 一次导入本来也不该给新文件塞元数据。
        if not description:
            return False

        try:
            # The picture is opened **with** a context manager: the old
            # code left the file handle open, and every tag/rating/note
            # change leaked one — a long editing session ended with
            # hundreds of open handles and the import stopped working.
            with Image.open(filepath) as img:
                try:
                    exif_dict = piexif.load(img.info.get('exif', b''))
                except Exception:
                    exif_dict = {"0th": {}, "Exif": {}, "GPS": {}, "1st": {}, "Interop": {}}

                # All metadata → ImageDescription (macOS reads this)
                exif_dict["0th"][piexif.ImageIFD.ImageDescription] = description.encode("utf-8")

                # Also write XPKeywords for Windows compatibility
                if tags:
                    exif_dict["0th"][piexif.ImageIFD.XPKeywords] = ", ".join(tags).encode("utf-16le")

                # Rating for Windows
                if rating > 0:
                    exif_dict["0th"][piexif.ImageIFD.Rating] = rating

                exif_bytes = piexif.dump(exif_dict)
                # An animated GIF must keep its frames. Writing the picture
                # back through Pillow flattens it to a single frame — the
                # animation is gone, and the file is much smaller than the one
                # the upstream answered with. A GIF has no EXIF block to
                # speak of, so the metadata has nowhere to go anyway: the file
                # is left exactly as it is.
                if _is_animated_gif(img):
                    return False

                # 内容**已经一样**就别重写了。
                #
                # 每次加标签、每次改评分都会走到这里，而描述串往往和
                # 文件里已经写着的一模一样（比如把同一张图加进同一个
                # 文件夹两次，或者改了一个不影响描述的字段）。这时候
                # 一次完整的「解码 + EXIF 解析 + 全图重新编码 + 原子
                # 替换」全是白费 —— 文件的内容不会变，但图片被重新压过
                # 一次（有损格式会掉画质）。
                #
                # 读一下文件里现有的 ImageDescription，和要写的比一比。
                existing = exif_dict["0th"].get(piexif.ImageIFD.ImageDescription)
                if isinstance(existing, bytes):
                    try:
                        existing = existing.decode("utf-8")
                    except UnicodeDecodeError:
                        existing = None
                if existing == description:
                    return False

                # The picture is written to a **temporary file** and then
                # moved into place. ``img.save(filepath)`` writes straight
                # into the original, so a crash (or a full disk) halfway
                # through left a half-written picture behind — and the
                # original bytes were gone. ``os.replace`` is atomic on
                # every platform Magpie runs on, so the file on disk is
                # either the old one or the new one, never a mixture.
                _write_image_atomically(img, filepath, exif_bytes)

            # macOS: write Finder tags + comment as xattr
            import sys
            import plistlib
            if sys.platform == 'darwin':
                try:
                    # Finder comment
                    if description:
                        comment_plist = plistlib.dumps(description.encode('utf-8'), fmt=plistlib.FMT_BINARY)
                        os.setxattr(filepath, 'com.apple.metadata:kMDItemFinderComment', comment_plist)
                    # Finder tags (colored labels)
                    if tags:
                        tag_plist = plistlib.dumps([t for t in tags], fmt=plistlib.FMT_BINARY)
                        os.setxattr(filepath, 'com.apple.metadata:_kMDItemUserTags', tag_plist)
                except Exception:
                    # The xattr is a nice-to-have — the EXIF block is the
                    # one that matters, and it is already written.
                    pass
            return True
        except Exception as exc:
            # The metadata could not be written. The picture itself is
            # untouched (the write was atomic), but the caller has to
            # know — otherwise the database and the file drift apart
            # without a trace.
            _log_warning("写入图片元数据失败：%s（%s）" % (filepath, exc))
            return False

    # ── Color Extraction ────────────────────────────────────────────────────

    def _extract_colors(self, img):
        try:
            if img.mode not in ('RGB', 'RGBA'):
                img = img.convert('RGBA' if 'A' in img.getbands() else 'RGB')

            def image_data(image):
                get_flattened = getattr(image, "get_flattened_data", None)
                return get_flattened() if get_flattened else image.getdata()

            if img.mode == 'RGBA':
                working = img.copy()
                working.thumbnail((160, 160))
                pixels = [
                    (r, g, b)
                    for r, g, b, a in image_data(working)
                    if a >= 96
                ]
                if not pixels:
                    return '#808080', ['#808080']
                quantized = Image.new('RGB', (len(pixels), 1))
                quantized.putdata(pixels)
            else:
                quantized = img.convert('RGB')
                quantized.thumbnail((160, 160))

            q = quantized.quantize(colors=24, method=Image.Quantize.FASTOCTREE)
            q = q.convert('RGB')

            from collections import Counter
            import colorsys
            color_counts = Counter(image_data(q))
            common = color_counts.most_common(12)

            def to_hex(rgb):
                return '#{:02x}{:02x}{:02x}'.format(*rgb)

            def is_paper_background(rgb):
                r, g, b = [v / 255 for v in rgb]
                _h, lightness, saturation = colorsys.rgb_to_hls(r, g, b)
                return lightness > 0.92 and saturation < 0.22

            dominant_rgb = common[0][0]
            if is_paper_background(dominant_rgb):
                for rgb, _count in common[1:]:
                    if not is_paper_background(rgb):
                        dominant_rgb = rgb
                        break

            palette = [to_hex(dominant_rgb)]
            for rgb, _count in common:
                color = to_hex(rgb)
                if color not in palette:
                    palette.append(color)
                if len(palette) >= 5:
                    break
            return palette[0], palette
        except Exception:
            return '#808080', ['#808080']

    def _md5(self, filepath, chunk_size=8192):
        h = hashlib.md5()
        with open(filepath, 'rb') as f:
            while True:
                chunk = f.read(chunk_size)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()

    # ── Image Query ─────────────────────────────────────────────────────────

    def list_images(self, folder_id=None, tag=None, rating_min=None,
                    color=None, limit=50, offset=0, order='imported_at DESC'):
        # A negative LIMIT means "no limit" to SQLite, so an unchecked
        # ``limit=-1`` would hand the whole library to the caller. The
        # bounds are the same ones ``list_images_advanced`` already uses.
        limit = max(1, min(int(limit or 50), 200))
        offset = max(0, int(offset or 0))

        query = "SELECT id, filepath, filename, width, height, format, rating, dominant_color FROM images WHERE " + self._layer_visible_clause()
        params = []

        if folder_id is not None:
            query += " AND folder_id=?"
            params.append(folder_id)

        if rating_min is not None:
            query += " AND rating >= ?"
            params.append(rating_min)

        if tag:
            query += """ AND id IN (
                SELECT image_id FROM image_tags
                JOIN tags ON tags.id = image_tags.tag_id
                WHERE tags.name = ?
            )"""
            params.append(tag)

        if color:
            query += " AND dominant_color IS NOT NULL"

        # The order is interpolated into the SQL text (SQLite cannot bind
        # an ``ORDER BY``), so it goes through the whitelist first.
        query += f" ORDER BY {safe_image_order(order)}"

        # The colour filter is a distance check that cannot live in SQL,
        # so the colour path has to fetch the rows and filter them in
        # Python. The rows are still bounded -- but the bound has to be
        # generous enough to cover the rows the filter drops, otherwise a
        # page can come back empty while matching pictures exist further
        # down. The page is cut *after* the filter.
        if color:
            scan_limit = max(limit, 200) * (offset + 1)
            query += " LIMIT ?"
            params.append(scan_limit)
        else:
            query += " LIMIT ? OFFSET ?"
            params.extend([limit, offset])

        rows = self.conn.execute(query, params).fetchall()

        if color:
            rows = [r for r in rows if r[7] and self._color_distance(r[7], color) < 80]
            start = offset or 0
            rows = rows[start:start + limit]

        return rows

    def count_images(self, folder_id=None, tag=None):
        query = "SELECT COUNT(*) FROM images WHERE " + self._layer_visible_clause()
        params = []
        if folder_id is not None:
            query += " AND folder_id=?"
            params.append(folder_id)
        if tag:
            query += """ AND id IN (
                SELECT image_id FROM image_tags
                JOIN tags ON tags.id = image_tags.tag_id
                WHERE tags.name = ?
            )"""
            params.append(tag)
        return self.conn.execute(query, params).fetchone()[0]

    def get_image(self, image_id):
        """Get full image record as dict."""
        row = self.conn.execute(
            "SELECT id, filepath, filename, file_size, width, height, format, "
            "md5, phash, dhash, dominant_color, palette, rating, note, "
            "folder_id, storage_mode, created_at, modified_at, imported_at, "
            "pinned_at "
            "FROM images WHERE id=?",
            (image_id,),
        ).fetchone()
        if not row:
            return None
        return {
            'id': row[0], 'filepath': row[1], 'filename': row[2],
            'file_size': row[3], 'width': row[4], 'height': row[5],
            'format': row[6], 'md5': row[7], 'phash': row[8],
            'dhash': row[9], 'dominant_color': row[10], 'palette': row[11],
            'rating': row[12], 'note': row[13], 'folder_id': row[14],
            'storage_mode': row[15] or 'reference',
            'created_at': row[16], 'modified_at': row[17], 'imported_at': row[18],
            'pinned_at': row[19] if len(row) > 19 else None,
        }

    def search(self, keyword):
        """Full-text search over filename / note / tag.

        Kept for backwards compatibility — ``list_images_advanced`` is the
        richer version (structured filters + relevance + tags).
        """
        return self.conn.execute(
            """SELECT DISTINCT i.id, i.filepath, i.filename, i.width, i.height,
                      i.format, i.rating, i.dominant_color
               FROM images i
               LEFT JOIN image_tags it ON i.id = it.image_id
               LEFT JOIN tags t ON it.tag_id = t.id
               WHERE i.filename LIKE ? OR i.note LIKE ? OR t.name LIKE ?
               LIMIT 50""",
            (f'%{keyword}%', f'%{keyword}%', f'%{keyword}%'),
        ).fetchall()

    # ── Advanced search (the one the chat assistant uses) ────────────────

    def _advanced_where(self, keyword=None, tag=None, tags=None,
                        rating_min=None, folder_id=None):
        """The WHERE clause shared by ``list_images_advanced`` and
        ``count_images_advanced``.

        The two used to build their filter **separately** — and not
        quite the same one. Any difference showed up as a count that did
        not match the list it was counting, which is the kind of bug that
        only shows up in the picker panel (page 2 of 3 is empty, but the
        header says there are three pages).

        Building it once means the count and the list can never drift
        apart again.

        Returns ``(where, params)`` — the clauses and their values, in
        the order the values have to be bound.
        """
        where = ["1=1", self._layer_visible_clause("i.")]
        params = []

        if folder_id is not None:
            where.append("i.folder_id = ?")
            params.append(folder_id)

        if rating_min is not None:
            where.append("i.rating >= ?")
            params.append(int(rating_min))

        wanted_tags = []
        if tag:
            wanted_tags.append(str(tag))
        for name in (tags or []):
            name = str(name or "").strip()
            if name and name not in wanted_tags:
                wanted_tags.append(name)

        # Every requested tag has to be on the image (AND, not OR).
        #
        # ``LOWER(t.name) = LOWER(?)`` is a **function** on the column, so
        # the plain UNIQUE index on tags(name) cannot serve it — SQLite
        # would have to scan every tag row for every candidate image.
        # ``idx_tags_name_lower`` (a functional index) is what makes
        # this an index lookup instead of a scan.
        for name in wanted_tags:
            where.append("""EXISTS (
                SELECT 1 FROM image_tags it
                JOIN tags t ON t.id = it.tag_id
                WHERE it.image_id = i.id AND LOWER(t.name) = LOWER(?)
            )""")
            params.append(name)

        if keyword:
            needle = f"%{keyword.strip()}%"
            where.append("""(
                i.filename LIKE ? OR i.note LIKE ? OR i.gen_prompt LIKE ? OR
                EXISTS (
                    SELECT 1 FROM image_tags it
                    JOIN tags t ON t.id = it.tag_id
                    WHERE it.image_id = i.id AND t.name LIKE ?
                )
            )""")
            params.extend([needle, needle, needle, needle])

        return where, params

    def list_images_advanced(self, keyword=None, tag=None, tags=None,
                             rating_min=None, color=None, folder_id=None,
                             limit=20, offset=0, order='imported_at DESC',
                             include_tags=True):
        """Search images with structured filters AND a free-text keyword.

        The old ``search()`` could not do both at once: a keyword hit
        ignored every other filter, and the structured path had no
        keyword. This one combines them.

        ``tags`` is a list of tag names that must ALL be present (AND);
        ``tag`` is a single tag kept for the tool schema's convenience.

        Returns a list of dicts with the image fields **plus** its tags,
        so the caller does not need one extra query per row to know what
        the picture is tagged with.
        """
        limit = max(1, min(int(limit or 20), 200))
        offset = max(0, int(offset or 0))

        where, params = self._advanced_where(
            keyword=keyword, tag=tag, tags=tags,
            rating_min=rating_min, folder_id=folder_id,
        )

        if color:
            where.append("i.dominant_color IS NOT NULL")

        query = """SELECT i.id, i.filepath, i.filename, i.width, i.height,
                          i.format, i.rating, i.dominant_color, i.folder_id,
                          i.imported_at
                   FROM images i WHERE """ + " AND ".join(where)

        # Relevance ordering when there is a keyword: an exact filename
        # hit beats a filename that merely contains the word, and both
        # beat a tag/note hit. Without a keyword the caller's sort wins.
        if keyword:
            query += """
                ORDER BY
                    CASE WHEN LOWER(i.filename) = LOWER(?) THEN 0
                         WHEN LOWER(i.filename) LIKE LOWER(?) THEN 1
                         ELSE 2 END,
                    i.rating DESC,
                    i.imported_at DESC, i.id DESC"""
            exact = keyword.strip()
            params.extend([exact, f"%{exact}%"])
        else:
            # The order is interpolated into the SQL text, so it goes
            # through the whitelist first -- the table is joined as ``i``.
            # The id is the tie-break everywhere: two pictures that share
            # a timestamp (or a rating) still have a defined place.
            query += " ORDER BY " + safe_image_order(
                order, default="imported_at DESC", prefix="i.") + ", i.id DESC"

        if color:
            # The colour filter is a distance check that cannot live in
            # SQL, so the rows have to be filtered in Python. The SQL
            # window is widened to cover the rows the filter drops --
            # otherwise a page can come back empty while matching
            # pictures exist further down. The page is cut *after* the
            # filter, not before it.
            query += " LIMIT ?"
            params.append(max(limit, 200) * (offset + 1))
        else:
            query += " LIMIT ? OFFSET ?"
            params.extend([limit, offset])

        rows = self.conn.execute(query, params).fetchall()

        # The colour filter is a distance check, so it cannot live in
        # SQL -- it runs on the fetched rows.
        if color:
            rows = [r for r in rows
                    if r[7] and self._color_distance(r[7], color) < 80]
            rows = rows[offset:offset + limit]

        results = []
        # 标签是**一次**查出来的，不是每行一次。
        #
        # 旧写法对每一行都调一次 ``get_tags`` —— 那是一次 SELECT。
        # 一页 60 张图就是 61 次往返，200 张就是 201 次。这个方法的
        # docstring 甚至写着「so the caller does not need one extra query
        # per row」，而实现恰恰相反。
        #
        # 现在用一条 ``IN`` 查询把所有行的标签一次取回来，再在 Python
        # 里按 id 分组。排序规则和 ``get_tags`` 的 ``ORDER BY t.name``
        # 完全一样，所以结果逐项相同。
        tag_map = self._get_tags_bulk([row[0] for row in rows]) if include_tags else {}
        for row in rows:
            item = {
                "id": row[0],
                "filepath": row[1],
                "filename": row[2],
                "width": row[3],
                "height": row[4],
                "format": row[5],
                "rating": row[6],
                "dominant_color": row[7],
                "folder_id": row[8],
                "imported_at": row[9],
                "tags": tag_map.get(row[0], []),
            }
            results.append(item)
        return results

    def _get_tags_bulk(self, image_ids):
        """The tags of many pictures at once.

        Returns ``{image_id: [tag names]}``. The names are ordered the
        same way ``get_tags`` orders them (``ORDER BY t.name``), so a
        caller can use either interchangeably.

        A picture with no tags is simply absent from the mapping — the
        callers use ``.get(id, [])``.
        """
        ids = [int(image_id) for image_id in image_ids if image_id is not None]
        if not ids:
            return {}
        tag_map = {}
        # SQLite 的变量上限是 999（老版本）/ 32766（新版本）。分批查询，
        # 这样页大小调到最大也不会撞上限。
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            placeholders = ",".join("?" * len(chunk))
            rows = self.conn.execute(
                f"""SELECT it.image_id, t.name FROM tags t
                    JOIN image_tags it ON t.id = it.tag_id
                    WHERE it.image_id IN ({placeholders})
                    ORDER BY it.image_id, t.name""",
                chunk,
            ).fetchall()
            for image_id, name in rows:
                tag_map.setdefault(image_id, []).append(name)
        return tag_map

    def search_tags(self, query=None, limit=30):
        """Tags matching a query, most used first.

        Without a query this is the full tag list (what the old
        ``list_all_tags`` returned). With one it is a prefix/substring
        match, so the assistant does not have to pull every tag in the
        library just to find the one it half-remembers.
        """
        if query:
            needle = f"%{str(query).strip().lower()}%"
            return self.conn.execute(
                """SELECT t.name, COUNT(it.image_id) as cnt
                   FROM tags t
                   LEFT JOIN image_tags it ON t.id = it.tag_id
                   WHERE LOWER(t.name) LIKE ?
                   GROUP BY t.id ORDER BY cnt DESC, t.name LIMIT ?""",
                (needle, max(1, min(int(limit or 30), 200))),
            ).fetchall()
        return self.conn.execute(
            """SELECT t.name, COUNT(it.image_id) as cnt
               FROM tags t
               LEFT JOIN image_tags it ON t.id = it.tag_id
               GROUP BY t.id ORDER BY cnt DESC, t.name LIMIT ?""",
            (max(1, min(int(limit or 30), 200)),),
        ).fetchall()

    def count_images_advanced(self, keyword=None, tag=None, tags=None,
                              rating_min=None, folder_id=None):
        """How many images a search would return (for pagination).

        The filter comes from the **same** builder as
        ``list_images_advanced`` — the count and the list can never
        disagree about what "matching" means.
        """
        where, params = self._advanced_where(
            keyword=keyword, tag=tag, tags=tags,
            rating_min=rating_min, folder_id=folder_id,
        )
        total = self.conn.execute(
            "SELECT COUNT(*) FROM images i WHERE " + " AND ".join(where),
            params,
        ).fetchone()[0]
        return total

    def _color_distance(self, hex1, hex2):
        r1, g1, b1 = int(hex1[1:3], 16), int(hex1[3:5], 16), int(hex1[5:7], 16)
        r2, g2, b2 = int(hex2[1:3], 16), int(hex2[3:5], 16), int(hex2[5:7], 16)
        return ((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2) ** 0.5

    # ── Tags ────────────────────────────────────────────────────────────────

    def add_tag(self, image_id, tag_name):
        tag_name = tag_name.strip().lower()
        if not tag_name:
            return
        # The tag row and the join row are written **together**. The
        # old code inserted the tag first and committed only the join
        # — so a failure in between left an orphan tag row: a tag that
        # exists in the tag list but is on no picture.
        try:
            self.conn.execute(
                "INSERT OR IGNORE INTO tags(name) VALUES(?)", (tag_name,))
            tag = self.conn.execute(
                "SELECT id FROM tags WHERE name=?", (tag_name,)
            ).fetchone()
            if not tag:
                return
            self.conn.execute(
                "INSERT OR IGNORE INTO image_tags(image_id, tag_id) VALUES(?,?)",
                (image_id, tag[0]),
            )
            self.conn.commit()
            self.embed_metadata(image_id)
        except sqlite3.IntegrityError:
            self.conn.rollback()
        except Exception:
            self.conn.rollback()
            raise

    def remove_tag(self, image_id, tag_name):
        self.conn.execute(
            """DELETE FROM image_tags
               WHERE image_id=? AND tag_id=(SELECT id FROM tags WHERE name=?)""",
            (image_id, tag_name.strip().lower()),
        )
        self.conn.commit()
        self.embed_metadata(image_id)

    def get_tags(self, image_id):
        rows = self.conn.execute(
            """SELECT t.name FROM tags t
               JOIN image_tags it ON t.id = it.tag_id
               WHERE it.image_id=?
               ORDER BY t.name""",
            (image_id,),
        ).fetchall()
        return [r[0] for r in rows]

    def list_all_tags(self):
        return self.conn.execute(
            """SELECT t.name, COUNT(it.image_id) as cnt
               FROM tags t
               LEFT JOIN image_tags it ON t.id = it.tag_id
               GROUP BY t.id ORDER BY cnt DESC"""
        ).fetchall()

    def rename_tag(self, old_name, new_name):
        old_name = old_name.strip().lower()
        new_name = new_name.strip().lower()
        if not old_name or not new_name:
            raise ValueError("Tag name required")
        if old_name == new_name:
            return {"name": new_name, "moved": 0}

        old = self.conn.execute("SELECT id FROM tags WHERE name=?", (old_name,)).fetchone()
        if not old:
            raise ValueError(f"Tag '{old_name}' not found")
        old_id = old[0]
        image_ids = [
            row[0] for row in self.conn.execute(
                "SELECT image_id FROM image_tags WHERE tag_id=?", (old_id,)
            ).fetchall()
        ]

        self.conn.execute("INSERT OR IGNORE INTO tags(name) VALUES(?)", (new_name,))
        new_id = self.conn.execute("SELECT id FROM tags WHERE name=?", (new_name,)).fetchone()[0]
        for image_id in image_ids:
            self.conn.execute(
                "INSERT OR IGNORE INTO image_tags(image_id, tag_id) VALUES(?,?)",
                (image_id, new_id),
            )
        self.conn.execute("DELETE FROM image_tags WHERE tag_id=?", (old_id,))
        self.conn.execute("DELETE FROM tags WHERE id=?", (old_id,))
        self.conn.commit()
        for image_id in image_ids:
            self.embed_metadata(image_id)
        return {"name": new_name, "moved": len(image_ids)}

    def delete_tag(self, tag_name):
        tag_name = tag_name.strip().lower()
        if not tag_name:
            raise ValueError("Tag name required")
        tag = self.conn.execute("SELECT id FROM tags WHERE name=?", (tag_name,)).fetchone()
        if not tag:
            raise ValueError(f"Tag '{tag_name}' not found")
        tag_id = tag[0]
        image_ids = [
            row[0] for row in self.conn.execute(
                "SELECT image_id FROM image_tags WHERE tag_id=?", (tag_id,)
            ).fetchall()
        ]
        self.conn.execute("DELETE FROM image_tags WHERE tag_id=?", (tag_id,))
        self.conn.execute("DELETE FROM tags WHERE id=?", (tag_id,))
        self.conn.commit()
        for image_id in image_ids:
            self.embed_metadata(image_id)
        return len(image_ids)

    # ── Rating & Notes ──────────────────────────────────────────────────────

    def set_rating(self, image_id, rating):
        # The schema has ``CHECK(rating >= 0 AND rating <= 5)``, so an
        # out-of-range value would raise an ``IntegrityError`` in the
        # middle of the request — a 500 for something the caller got
        # wrong. The clamp happens here, so every caller (the HTTP
        # route, the MCP tool, the CLI, the chat tool) is safe.
        rating = _clamp_rating(rating)
        self.conn.execute("UPDATE images SET rating=? WHERE id=?", (rating, image_id))
        self.conn.commit()
        self.embed_metadata(image_id)

    def set_note(self, image_id, note):
        self.conn.execute("UPDATE images SET note=? WHERE id=?", (note, image_id))
        self.conn.commit()
        self.embed_metadata(image_id)

    def set_pinned(self, image_id, pinned):
        """置顶 / 取消置顶这张图。

        用 ``pinned_at`` 时间戳而不是布尔：多张置顶按置顶先后排，
        取消置顶写回 NULL 就自动回落原排序。返回是否命中了图片。
        """
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f") if pinned else None
        cur = self.conn.execute(
            "UPDATE images SET pinned_at=? WHERE id=?", (now, image_id))
        self.conn.commit()
        return cur.rowcount > 0

    def rename_image(self, image_id, filename):
        filename = os.path.basename((filename or "").strip())
        filename = filename.replace("/", "").replace("\\", "")
        if not filename or filename in {".", ".."}:
            raise ValueError("Filename required")

        row = self.conn.execute("SELECT filename FROM images WHERE id=?", (image_id,)).fetchone()
        if not row:
            raise ValueError(f"Image #{image_id} not found")
        old_name = row[0] or ""
        if not os.path.splitext(filename)[1]:
            old_ext = os.path.splitext(old_name)[1]
            if old_ext:
                filename += old_ext

        self.conn.execute("UPDATE images SET filename=? WHERE id=?", (filename, image_id))
        self.conn.commit()
        self.embed_metadata(image_id)
        return filename

    # ── Duplicate Detection ─────────────────────────────────────────────────

    def find_duplicates(self, method='phash', threshold=10):
        if method == 'md5':
            rows = self.conn.execute(
                """SELECT md5, GROUP_CONCAT(id), GROUP_CONCAT(filepath, '|||')
                   FROM images WHERE md5 IS NOT NULL
                   GROUP BY md5 HAVING COUNT(*) > 1"""
            ).fetchall()
            return [{'ids': [int(x) for x in r[1].split(',')],
                     'paths': r[2].split('|||'), 'hash': r[0]} for r in rows]

        hash_col = 'phash' if method == 'phash' else 'dhash'
        rows = self.conn.execute(
            f"SELECT id, filepath, {hash_col} FROM images WHERE {hash_col} IS NOT NULL"
        ).fetchall()
        hashes = [(row[0], row[1], imagehash.hex_to_hash(row[2])) for row in rows]
        by_id = {row[0]: row for row in hashes}
        order_by_id = {row[0]: index for index, row in enumerate(hashes)}
        tree = _BKTree(lambda left, right: left[2] - right[2])
        for row in hashes:
            tree.add(row)

        groups = []
        visited = set()
        for row in hashes:
            image_id = row[0]
            if image_id in visited:
                continue
            matches = sorted(
                (candidate for candidate in tree.search(row, threshold) if candidate[0] not in visited),
                key=lambda candidate: order_by_id[candidate[0]],
            )
            group = []
            for candidate in matches:
                candidate_id = candidate[0]
                if candidate_id in visited:
                    continue
                group.append(by_id[candidate_id])
                visited.add(candidate_id)
            if len(group) > 1:
                groups.append({
                    'ids': [g[0] for g in group],
                    'paths': [g[1] for g in group],
                    'distance': threshold,
                })
        return groups

    # ── Folders ─────────────────────────────────────────────────────────────

    def create_folder(self, name, parent_id=None):
        cursor = self.conn.execute(
            "INSERT INTO folders(name, parent_id) VALUES(?,?)", (name, parent_id))
        self.conn.commit()
        return cursor.lastrowid

    def list_folders(self, parent_id=None):
        where = "parent_id IS NULL" if parent_id is None else "parent_id=?"
        params = [] if parent_id is None else [parent_id]
        return self.conn.execute(
            f"SELECT id, name FROM folders WHERE {where} ORDER BY name", params
        ).fetchall()

    def folder_exists(self, folder_id):
        """True when the folder exists.

        A folder can be deleted while a task is still running, and the
        ``folder_id`` of an image is a foreign key — importing into a
        folder that is gone would fail the whole import. The caller uses
        this to fall back to the unfiled library.
        """
        if folder_id is None:
            return True
        row = self.conn.execute(
            "SELECT id FROM folders WHERE id=?", (folder_id,)).fetchone()
        return row is not None

    def set_folder(self, image_id, folder_id):
        self.conn.execute(
            "UPDATE images SET folder_id=? WHERE id=?", (folder_id, image_id))
        self.conn.commit()

    def set_preview_cover(self, image_id, cover_image_id):
        """把某张原图的预览编辑封面记为 cover_image_id（图库卡片预览图）。

        用户在预览右侧生成信息里选中哪张图、点「完成」回到图库，
        那张就成为这张原图在图库里的预览图。传 0/空清除显式封面，
        回退到最新一层已完成结果。
        """
        try:
            cover = int(cover_image_id or 0)
        except (TypeError, ValueError):
            cover = 0
        cur = self.conn.execute(
            "UPDATE images SET preview_cover_image_id=? WHERE id=?",
            (cover, image_id))
        self.conn.commit()
        return cur.rowcount > 0

    # ── 项目归档 ─────────────────────────────────────────────────────────────

    def set_folder_archived(self, folder_id, archived, archived_at=None):
        """把项目标记为归档 / 取消归档。

        归档只影响项目在侧边栏里的可见性 —— 图片本身不会被删除，
        取消归档后项目原样回来。
        """
        if archived:
            self.conn.execute(
                "UPDATE folders SET archived=1, archived_at=? WHERE id=?",
                (archived_at, folder_id))
        else:
            self.conn.execute(
                "UPDATE folders SET archived=0, archived_at=NULL WHERE id=?",
                (folder_id,))
        self.conn.commit()

    def rename_folder(self, folder_id, name):
        name = (name or "").strip()
        if not name:
            raise ValueError("Folder name required")
        cur = self.conn.execute("UPDATE folders SET name=? WHERE id=?", (name, folder_id))
        self.conn.commit()
        if cur.rowcount == 0:
            raise ValueError(f"Folder #{folder_id} not found")
        return name

    def merge_folder(self, source_id, target_id):
        if source_id == target_id:
            raise ValueError("Choose a different target folder")
        source = self.conn.execute("SELECT name FROM folders WHERE id=?", (source_id,)).fetchone()
        if not source:
            raise ValueError(f"Folder #{source_id} not found")
        if target_id is not None:
            target = self.conn.execute("SELECT name FROM folders WHERE id=?", (target_id,)).fetchone()
            if not target:
                raise ValueError(f"Folder #{target_id} not found")
        moved = self.conn.execute("UPDATE images SET folder_id=? WHERE folder_id=?", (target_id, source_id)).rowcount
        self.conn.execute("UPDATE folders SET parent_id=? WHERE parent_id=?", (target_id, source_id))
        self.conn.execute("DELETE FROM folders WHERE id=?", (source_id,))
        self.conn.commit()
        return moved

    def delete_folder(self, folder_id, delete_images=False, delete_files=False):
        row = self.conn.execute("SELECT name FROM folders WHERE id=?", (folder_id,)).fetchone()
        if not row:
            raise ValueError(f"Folder #{folder_id} not found")
        image_ids = [r[0] for r in self.conn.execute("SELECT id FROM images WHERE folder_id=?", (folder_id,)).fetchall()]
        if delete_images:
            for image_id in image_ids:
                self.delete_image(image_id, delete_file=delete_files)
        else:
            self.conn.execute("UPDATE images SET folder_id=NULL WHERE folder_id=?", (folder_id,))
        self.conn.execute("UPDATE folders SET parent_id=NULL WHERE parent_id=?", (folder_id,))
        self.conn.execute("DELETE FROM folders WHERE id=?", (folder_id,))
        self.conn.commit()
        return len(image_ids)

    # ── Stats ───────────────────────────────────────────────────────────────

    def stats(self):
        total = self.conn.execute(
            "SELECT COUNT(*) FROM images WHERE " + self._layer_visible_clause()).fetchone()[0]
        total_tags = self.conn.execute("SELECT COUNT(*) FROM tags").fetchone()[0]
        total_folders = self.conn.execute("SELECT COUNT(*) FROM folders").fetchone()[0]
        formats = self.conn.execute(
            "SELECT format, COUNT(*) FROM images GROUP BY format ORDER BY COUNT(*) DESC"
        ).fetchall()
        ratings = self.conn.execute(
            "SELECT rating, COUNT(*) FROM images GROUP BY rating ORDER BY rating"
        ).fetchall()
        return {
            'total_images': total, 'total_tags': total_tags,
            'total_folders': total_folders,
            'formats': dict(formats), 'ratings': dict(ratings),
        }

    # ── AI generation provenance ───────────────────────────────────────────

    def set_generation_info(self, image_id, prompt=None, model=None,
                            provider=None, refs=None, hidden_in_gallery=None):
        """Attach the generation provenance (prompt / model / refs) to an image.

        The values are only written when they are actually known, so a
        partial update never wipes data that was recorded earlier. ``refs``
        is a list of ``{"kind", "value", "name"}`` entries — the same shape
        the composer sends and the queue normalises.
        """
        if not image_id:
            return False
        fields = []
        values = []
        if prompt is not None:
            fields.append("gen_prompt=?")
            values.append(str(prompt))
        if model is not None:
            fields.append("gen_model=?")
            values.append(str(model))
        if provider is not None:
            fields.append("gen_provider=?")
            values.append(str(provider))
        if refs is not None:
            fields.append("gen_refs_json=?")
            values.append(json.dumps(refs, ensure_ascii=False))
        if hidden_in_gallery is not None:
            fields.append("hidden_in_gallery=?")
            values.append(1 if hidden_in_gallery else 0)
        if not fields:
            return False
        values.append(image_id)
        self.conn.execute(
            f"UPDATE images SET {', '.join(fields)} WHERE id=?", values)
        self.conn.commit()
        return True

    def get_generation_info(self, image_id):
        """The generation provenance of an image, or ``None`` when it has none."""
        row = self.conn.execute(
            "SELECT gen_prompt, gen_model, gen_provider, gen_refs_json "
            "FROM images WHERE id=?", (image_id,)).fetchone()
        if not row:
            return None
        try:
            refs = json.loads(row[3]) if row[3] else []
        except (ValueError, TypeError):
            refs = []
        if not isinstance(refs, list):
            refs = []
        return {
            "prompt": row[0] or "",
            "model": row[1] or "",
            "provider": row[2] or "",
            "refs": refs,
        }

    def set_image_layers(self, image_id, layers):
        """Attach the layer group this picture belongs to.

        ``layers`` is the normalised group (see ``magpie.layers``); every
        member of the group carries the same list, so whichever layer the
        user opens, the whole group is one read away.
        """
        if not image_id:
            return False
        self.conn.execute(
            "UPDATE images SET gen_layers_json=? WHERE id=?",
            (json.dumps(layers or [], ensure_ascii=False), image_id))
        self.conn.commit()
        return True

    def _layer_owner_dir(self, owner_image_id):
        lib_dir = os.path.dirname(os.path.abspath(self.db_path))
        return os.path.join(lib_dir, "layers", str(int(owner_image_id)))

    def import_layer_file(self, source_path, owner_image_id, index=None):
        """Store one cut-out as an attached file of its composite picture.

        New decomposition results keep only the composite/background as an
        ``images`` row; the foreground layers are files under
        ``layers/<owner_image_id>/`` and never get rows of their own, so
        the gallery grid stays one tile per decomposition. Returns the
        file name (relative to the owner's layer directory), or ``None``
        when the source cannot be read.
        """
        if not source_path or not os.path.isfile(source_path):
            return None
        if not owner_image_id:
            return None
        owner_dir = self._layer_owner_dir(owner_image_id)
        os.makedirs(owner_dir, exist_ok=True)
        ext = os.path.splitext(source_path)[1].lower() or ".png"
        if index is None:
            index = sum(1 for name in os.listdir(owner_dir)
                        if os.path.isfile(os.path.join(owner_dir, name)))
        md5_hash, temp_path = _copy_and_hash_atomically(
            source_path, owner_dir, ext)
        filename = "%s-%s%s" % (int(index), md5_hash[:8], ext)
        try:
            os.replace(temp_path, os.path.join(owner_dir, filename))
        except Exception:
            try:
                os.remove(temp_path)
            except OSError:
                pass
            return None
        return filename

    def layer_file_path(self, owner_image_id, layer_file):
        """Absolute path of an attached layer file, or ``None``.

        ``layer_file`` comes from stored JSON (and therefore from
        clients), so it is treated as hostile: only a plain file name
        inside the owner's own layer directory resolves.
        """
        if not owner_image_id or not layer_file:
            return None
        name = os.path.basename(str(layer_file).replace("\\", "/"))
        if not name or name in (".", ".."):
            return None
        owner_dir = os.path.realpath(self._layer_owner_dir(owner_image_id))
        candidate = os.path.realpath(os.path.join(owner_dir, name))
        if os.path.dirname(candidate) != owner_dir:
            return None
        return candidate

    def _stored_image_layers(self, image_id):
        """The layer group stored on the row itself (no backfill)."""
        row = self.conn.execute(
            "SELECT gen_layers_json FROM images WHERE id=?",
            (image_id,)).fetchone()
        if not row or not row[0]:
            return []
        try:
            layers = json.loads(row[0])
        except (ValueError, TypeError):
            return []
        if not isinstance(layers, list):
            return []
        # Groups stored before placement/crop existed only carry bbox.
        # Re-normalise them in place so every layer gets its native
        # placement (and the group is persisted back upgraded).
        try:
            from . import layers as layers_module
        except ImportError:
            import layers as layers_module
        if len(layers) >= 2 and any(
                isinstance(layer, dict) and not layer.get("placement")
                for layer in layers):
            try:
                enriched = layers_module.normalize_layers(
                    layers, filepath_of=self._layer_filepath,
                    owner_image_id=image_id,
                    layer_filepath_of=self.layer_file_path)
            except Exception:  # noqa: BLE001 - enrichment is best-effort
                enriched = []
            if len(enriched) == len(layers):
                try:
                    self.set_image_layers(image_id, enriched)
                    return enriched
                except Exception:  # noqa: BLE001
                    return enriched
            return layers
        # Groups stored before keys/roles existed: fill only what is
        # missing, so a user's saved alignment is never recomputed.
        if len(layers) >= 2 and any(
                isinstance(layer, dict)
                and (not layer.get("key") or not layer.get("role")
                     or "effective" not in layer
                     or (layer.get("layerFile")
                         and not str(layer.get("url") or "").endswith(
                             "/%s" % layer["layerFile"])))
                for layer in layers):
            try:
                upgraded, changed = layers_module.ensure_keys_and_roles(
                    layers, filepath_of=self._layer_filepath,
                    owner_image_id=image_id,
                    layer_filepath_of=self.layer_file_path)
            except Exception:  # noqa: BLE001 - enrichment is best-effort
                upgraded, changed = layers, False
            if changed:
                try:
                    self.set_image_layers(image_id, upgraded)
                except Exception:  # noqa: BLE001
                    pass
            return upgraded
        return layers

    def _layer_filepath(self, image_id):
        image = self.get_image(image_id)
        return image.get("filepath") if image else None

    def _backfill_image_layers(self, image_id):
        """Recover a picture's layer group from its task result.

        Pictures generated before the group was written onto the image
        row still carry ``result.layers`` on their task row (the same
        group the queue built). On first read, normalise it and store it
        on every member so later reads -- and the gallery list filter --
        can see it. Returns ``[]`` when no task holds a group for it.
        """
        try:
            from . import layers as layers_module
        except ImportError:  # pragma: no cover - loose-script execution
            import layers as layers_module
        patterns = [
            "%\"imageId\": " + str(int(image_id)) + "%",
            "%\"imageId\":" + str(int(image_id)) + "%",
        ]
        rows = self.conn.execute(
            "SELECT result_json FROM tasks WHERE result_json LIKE '%\"layers\"%'"
            " AND (image_id=? OR result_json LIKE ? OR result_json LIKE ?)",
            (image_id, patterns[0], patterns[1])).fetchall()
        for (result_json,) in rows:
            try:
                entries = (json.loads(result_json) or {}).get("layers")
            except (ValueError, TypeError):
                continue
            group = layers_module.normalize_layers(
                entries, filepath_of=self._layer_filepath,
                owner_image_id=image_id,
                layer_filepath_of=self.layer_file_path)
            if not group:
                continue
            if any(layer.get("imageId") == image_id for layer in group):
                for layer in group:
                    if layer.get("imageId"):
                        self.set_image_layers(layer["imageId"], group)
                return group
        return []

    def backfill_all_layer_groups(self):
        """Store every task-held layer group onto its member pictures.

        Returns how many groups were written. Used at startup so a
        library created before ``gen_layers_json`` existed is repaired
        once, instead of lazily per opened picture.
        """
        try:
            from . import layers as layers_module
        except ImportError:  # pragma: no cover - loose-script execution
            import layers as layers_module
        rows = self.conn.execute(
            "SELECT result_json FROM tasks"
            " WHERE result_json LIKE '%\"layers\"%'").fetchall()
        written = 0
        for (result_json,) in rows:
            try:
                entries = (json.loads(result_json) or {}).get("layers")
            except (ValueError, TypeError):
                continue
            owner = None
            for e in entries or []:
                if isinstance(e, dict) and e.get("imageId"):
                    owner = e.get("imageId")
                    break
            group = layers_module.normalize_layers(
                entries, filepath_of=self._layer_filepath,
                owner_image_id=owner,
                layer_filepath_of=self.layer_file_path)
            if len(group) < 2:
                continue
            for layer in group:
                if layer.get("imageId"):
                    self.set_image_layers(layer["imageId"], group)
            written += 1
        return written

    def get_image_layers(self, image_id):
        """The layer group of an image, or ``[]`` when it is single-layer."""
        if not image_id:
            return []
        stored = self._stored_image_layers(image_id)
        if stored:
            return stored
        try:
            return self._backfill_image_layers(image_id)
        except Exception:  # noqa: BLE001 - provenance must not fail a read
            return []

    @staticmethod
    def _layer_visible_clause(prefix=""):
        """SQL predicate keeping only a layer group's background in lists.

        A picture that belongs to a group is shown only when it is the
        group's background; foreground cut-outs live inside that picture's
        preview instead of as separate gallery tiles. The stored ``role``
        (see ``magpie.layers.assign_roles``) decides, so the list agrees
        with the workbench even when the background is not the lowest
        zIndex. Groups stored before roles existed fall back to the
        lowest-zIndex rule until they are re-normalised on read. Pictures
        without a group, or not listed in their own stored group, stay
        visible.
        """
        # Qualify with the table alias: json_each() exposes its own
        # ``id`` column, which would otherwise shadow the picture id
        # inside the EXISTS subqueries and match nothing.
        col = prefix + "gen_layers_json"
        idc = (prefix or "images.") + "id"
        if prefix:
            col = prefix + "gen_layers_json"
        else:
            col = "images.gen_layers_json"
        member = (f"FROM json_each({col}) je "
                  f"WHERE CAST(json_extract(je.value, '$.imageId') AS INTEGER) = {idc}")
        hidden_col = (prefix + "hidden_in_gallery") if prefix else "images.hidden_in_gallery"
        return (
            f"COALESCE({hidden_col}, 0) = 0 AND CASE WHEN {col} IS NULL OR {col} NOT LIKE '[%]' THEN 1 "
            f"WHEN NOT EXISTS (SELECT 1 {member}) THEN 1 "
            f"WHEN EXISTS (SELECT 1 {member} "
            f"AND json_extract(je.value, '$.role') = 'foreground') THEN 0 "
            f"WHEN EXISTS (SELECT 1 {member} "
            f"AND json_extract(je.value, '$.role') = 'background') THEN 1 "
            f"WHEN EXISTS (SELECT 1 {member} "
            f"AND CAST(json_extract(je.value, '$.zIndex') AS INTEGER) > "
            f"(SELECT MIN(CAST(json_extract(je2.value, '$.zIndex') AS INTEGER)) "
            f"FROM json_each({col}) je2)) THEN 0 "
            f"ELSE 1 END = 1"
        )

    # ── The pictures a prompt produced ──────────────────────────────────────

    def find_images_by_prompt(self, prompt, limit=3):
        """The pictures generated from ``prompt``, newest first.

        The composer shows a small gallery of them when the pointer rests
        on a prompt of the 「我的提示词」 panel — the user recognises the
        result of a prompt by its picture, not by its wording.

        Two sources are consulted, because a picture can be reached through
        either one:

        * ``images.gen_prompt`` — the prompt the *picture* was generated
          from. It is written when the queue imports the result, so it
          survives even when the task row is later pruned.
        * ``tasks.prompt`` + ``tasks.image_id`` — the task that produced
          the picture. The task row keeps the prompt the *person* wrote
          (the machine-written reference block travels beside it), which
          is exactly the wording the 「我的提示词」 panel stores.

        The task row wins over the picture row, because it carries the
        user's own words: the picture's ``gen_prompt`` may have the
        machine-written reference block glued onto it.

        A fuzzy match would show pictures of a *different* prompt, which is
        worse than showing none — so the match is exact, with one
        exception: the reference markers (``[图片 1 ]``) are stripped
        before the comparison. The panel stores the prompt in the
        composer's own numbering, while the task row stores it in the
        provider's numbering, and the two only differ in those numbers.
        """
        text = str(prompt or "").strip()
        if not text:
            return []

        images = self._images_by_exact_prompt(text, limit)
        if images:
            return images
        return self._images_by_normalized_prompt(text, limit)

    def _images_by_exact_prompt(self, text, limit):
        """The pictures whose prompt is exactly ``text``."""
        count = int(limit or 3)
        rows = self.conn.execute(
            """SELECT i.id, i.filename, i.width, i.height
               FROM images i
               WHERE TRIM(COALESCE(i.gen_prompt, '')) = ?
               ORDER BY i.imported_at DESC, i.id DESC
               LIMIT ?""",
            (text, count),
        ).fetchall()

        results = [{
            "id": row[0],
            "filename": row[1],
            "width": row[2],
            "height": row[3],
        } for row in rows]
        if len(results) >= count:
            return results

        # The pictures the tasks produced, that the picture rows did not
        # already cover.
        seen = {item["id"] for item in results}
        task_rows = self.conn.execute(
            """SELECT i.id, i.filename, i.width, i.height
               FROM tasks t
               JOIN images i ON i.id = t.image_id
               WHERE TRIM(COALESCE(t.prompt, '')) = ?
                 AND t.image_id IS NOT NULL
                 AND t.status = 'completed'
               ORDER BY t.created_at DESC, t.id DESC
               LIMIT ?""",
            (text, count),
        ).fetchall()
        for row in task_rows:
            if row[0] in seen:
                continue
            seen.add(row[0])
            results.append({
                "id": row[0],
                "filename": row[1],
                "width": row[2],
                "height": row[3],
            })
            if len(results) >= count:
                break
        return results

    def _images_by_normalized_prompt(self, text, limit):
        """The pictures whose prompt matches ``text`` once the markers are renumbered.

        Only reached when the exact match came up empty, so the scan is
        rare. It reads the prompts of the pictures that carry one and
        compares them in Python, because the comparison needs the
        normalisation the SQL ``=`` cannot do.

        The renumbering tells "把图1换成图2" and "把图2换成图1" apart, but
        two *different* prompts can still normalise to the same text — the
        numbering of the pictures is all that distinguishes them. The
        lookup therefore refuses to answer when it finds more than one
        distinct prompt that matches: showing the pictures of the wrong
        prompt is worse than showing none.
        """
        count = int(limit or 3)
        needle = _normalize_prompt_for_match(text)
        if not needle:
            return []

        rows = self.conn.execute(
            """SELECT id, filename, width, height, gen_prompt
               FROM images
               WHERE COALESCE(gen_prompt, '') <> ''
               ORDER BY imported_at DESC, id DESC
               LIMIT 500"""
        ).fetchall()

        results = []
        matched_prompts = set()
        for row in rows:
            if _normalize_prompt_for_match(row[4]) != needle:
                continue
            # The prompt behind the picture, verbatim — that is what tells
            # two different prompts apart, since they normalise alike.
            matched_prompts.add(str(row[4]))
            results.append({
                "id": row[0],
                "filename": row[1],
                "width": row[2],
                "height": row[3],
            })
            if len(results) >= count:
                break

        # More than one picture is fine — the same prompt can have been
        # used several times. But the *prompts* behind them have to be the
        # same prompt, and the renumbering cannot prove that.
        #
        # So the answer is only given when every match comes from the
        # same task — one prompt, one picture. Anything else is refused.
        return self._only_unambiguous(results, matched_prompts)

    def _only_unambiguous(self, images, matched_prompts=None):
        """The pictures, but only when they all come from one prompt.

        The fallback lookup compares the prompts with their reference
        markers renumbered, and the renumbering cannot always tell two
        prompts apart — the numbering of the pictures is all that
        distinguishes them. So the result is only handed out when the
        candidates belong to a single prompt, and is refused otherwise.

        The prompts come from two places: the picture rows themselves
        (``matched_prompts``) and the task rows that produced them. Both
        are consulted, because a task row may be pruned while the picture
        row survives — and the picture row is the one that still carries
        the wording.
        """
        if not images:
            return []
        if len(images) == 1 and not (matched_prompts or set()):
            return images

        prompts = set(matched_prompts or set())

        ids = [item["id"] for item in images]
        placeholders = ",".join("?" for _ in ids)
        rows = self.conn.execute(
            """SELECT DISTINCT t.prompt
               FROM tasks t JOIN images i ON i.id = t.image_id
               WHERE i.id IN (%s) AND t.prompt <> ''""" % placeholders,
            ids,
        ).fetchall()
        prompts |= {row[0] for row in rows}

        if len(prompts) > 1:
            # Two different prompts — the lookup cannot tell which one the
            # user meant. Refuse rather than guess.
            return []
        return images

    # ── Delete ──────────────────────────────────────────────────────────────

    def delete_image(self, image_id, delete_file=False):
        """Remove an image from the library.

        The **file is removed first** and the row afterwards. The old
        order (row first, file second) lost the file when the removal
        failed — the row was already gone, so the picture could not be
        found again and the file stayed on the disk forever. Now a
        failed removal aborts the whole operation, so the library and
        the disk stay in step.

        A picture in the ``reference`` mode lives **outside** the
        library — it is the user's own file, which Magpie only points
        at. Deleting it would delete a file the library never owned, so
        ``delete_file`` is refused for those.
        """
        row = self.conn.execute(
            "SELECT filepath, storage_mode FROM images WHERE id=?",
            (image_id,)).fetchone()
        if not row:
            return False
        filepath, storage_mode = row[0], row[1] or "reference"

        if delete_file and storage_mode != "reference":
            if os.path.isfile(filepath):
                try:
                    os.remove(filepath)
                except OSError as exc:
                    # The row is still there, so the picture can still be
                    # seen and the removal retried.
                    _log_warning("删除图片文件失败：%s（%s）" % (filepath, exc))
                    return False

        # 先清理所有指向这张图的任务/预览/图层引用，再删图片行；
        # 图片行没了但任务行还在时，这些引用必须变成可识别的“已删除”兜底，
        # 否则任务会永远停在破图卡上，既回不到图库也不能重跑。
        self.conn.execute("UPDATE tasks SET image_id=NULL WHERE image_id=?", (image_id,))
        self.conn.execute(
            "UPDATE images SET preview_cover_image_id=0 WHERE preview_cover_image_id=?",
            (image_id,))
        try:
            rows = self.conn.execute(
                "SELECT id, gen_layers_json FROM images WHERE gen_layers_json <> ''"
            ).fetchall()
            for owner_id, raw in rows:
                try:
                    group = json.loads(raw or '[]')
                except (ValueError, TypeError):
                    continue
                if not isinstance(group, list):
                    continue
                kept = []
                for layer in group:
                    layer_id = layer.get("imageId") if isinstance(layer, dict) else None
                    try:
                        same = bool(layer_id) and int(layer_id) == int(image_id)
                    except (TypeError, ValueError):
                        same = False
                    if not same:
                        kept.append(layer)
                if len(kept) != len(group):
                    self.conn.execute(
                        "UPDATE images SET gen_layers_json=? WHERE id=?",
                        (json.dumps(kept, ensure_ascii=False), owner_id))
        except Exception:
            pass
        self.conn.execute("DELETE FROM images WHERE id=?", (image_id,))
        self.conn.commit()
        return True

    # ── Settings (meta key/value store) ────────────────────────────────────

    def get_setting(self, key, default=None):
        row = self.conn.execute(
            "SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else default

    def set_setting(self, key, value):
        self.conn.execute(
            "INSERT INTO meta(key, value) VALUES(?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )
        self.conn.commit()

    def get_settings(self):
        rows = self.conn.execute("SELECT key, value FROM meta").fetchall()
        return {key: value for key, value in rows}

    # ── The global proxy default ───────────────────────────────────────────

    def get_proxy_default_mode(self):
        """The global proxy default — the machine-level fallback.

        The proxy is a property of the MACHINE, not of a channel: the same
        Clash configuration applies to every upstream. A channel may
        override it, but the default belongs in one place.
        """
        return image_http.normalize_proxy_mode(
            self.get_setting(PROXY_DEFAULT_MODE_KEY, "") or "")

    def set_proxy_default_mode(self, mode):
        """Store the global proxy default."""
        normalized = image_http.normalize_proxy_mode(mode)
        self.set_setting(PROXY_DEFAULT_MODE_KEY, normalized)
        return normalized

    # ── Providers (OpenTu provider profiles) ────────────────────────────────

    @staticmethod
    def _provider_row_to_dict(row):
        def _json(raw, fallback):
            if not raw:
                return fallback
            try:
                return json.loads(raw)
            except (ValueError, TypeError):
                return fallback

        return {
            'id': row[0],
            'name': row[1],
            'iconUrl': row[2] or '',
            'homepageUrl': row[3] or '',
            'providerType': row[4] or 'openai-compatible',
            'authType': row[5] or 'bearer',
            'apiFormat': row[6] or 'openai',
            'baseUrl': row[7] or '',
            'apiKey': row[8] or '',
            'enabled': bool(row[9]),
            'capabilities': _json(row[10], {}),
            'extraHeaders': _json(row[11], {}),
            'pricingUrl': row[12] or '',
            'cnyPerUsd': row[13] or 0,
            'pricingGroup': row[14] or '',
            'preferAsyncImageEndpoint': bool(row[15]),
            'models': _json(row[16], []),
            'catalog': _json(row[17], {}),
            'createdAt': row[18],
            'updatedAt': row[19],
            'imageApiCompatibility': row[20] or 'auto',
            'providerGroup': row[21] or '',
            # `endpoint_urls_json` / `proxy_url` are read from the database
            # but NOT exposed any more:
            #
            #   • the endpoints a user adds by hand are session state on the
            #     client (OpenTu's `customEndpointOptions`), so the list is
            #     never persisted;
            #   • the proxy has three positions — 「自动」, 「跟随系统」 and
            #     「直连」 — plus 「继承全局」, and the hand-written proxy
            #     address that `proxy_url` held has no field to enter it any
            #     more.
            #
            # `endpoint_mode` IS read: it is the 「自动选择」 position, and it
            # belongs to the channel — the endpoint panel is where the user
            # made the choice, so it has to survive a reopen.
            #
            # `proxy_mode` IS read too, for the same reason: the channel
            # panel is where the user picked the route, and 「继承全局」 has
            # to stay distinguishable from an explicit 「自动」 so that
            # changing the global default does not rewrite the channel.
            'endpointMode': _normalize_endpoint_mode(row[23]),
            'proxyMode': _normalize_proxy_mode(row[25]),
            'keepOriginalImage': bool(row[26]),
        }

    _PROVIDER_COLUMNS = (
        "id, name, icon_url, homepage_url, provider_type, auth_type, api_format, "
        "base_url, api_key, enabled, capabilities_json, extra_headers_json, "
        "pricing_url, cny_per_usd, pricing_group, prefer_async, models_json, "
        "catalog_json, created_at, updated_at, image_api_compatibility, "
        "provider_group, endpoint_urls_json, endpoint_mode, proxy_url, "
        "proxy_mode, keep_original_image"
    )

    def list_providers(self):
        rows = self.conn.execute(
            f"SELECT {self._PROVIDER_COLUMNS} FROM providers ORDER BY created_at, rowid"
        ).fetchall()
        return [self._provider_row_to_dict(row) for row in rows]

    def count_providers(self):
        row = self.conn.execute("SELECT COUNT(*) FROM providers").fetchone()
        return row[0] if row else 0

    def get_provider(self, provider_id):
        row = self.conn.execute(
            f"SELECT {self._PROVIDER_COLUMNS} FROM providers WHERE id=?", (provider_id,)
        ).fetchone()
        return self._provider_row_to_dict(row) if row else None

    def upsert_provider(self, provider):
        """Insert or update a provider profile. Returns the stored provider dict."""
        existing = self.get_provider(provider.get('id'))
        created_at = existing['createdAt'] if existing else None
        self.conn.execute(
            """INSERT INTO providers
               (id, name, icon_url, homepage_url, provider_type, auth_type, api_format,
                base_url, api_key, enabled, capabilities_json, extra_headers_json,
                pricing_url, cny_per_usd, pricing_group, prefer_async, models_json,
                catalog_json, created_at, updated_at, image_api_compatibility,
                provider_group, endpoint_urls_json, endpoint_mode, proxy_url,
                proxy_mode, keep_original_image)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(id) DO UPDATE SET
                 name=excluded.name,
                 icon_url=excluded.icon_url,
                 homepage_url=excluded.homepage_url,
                 provider_type=excluded.provider_type,
                 auth_type=excluded.auth_type,
                 api_format=excluded.api_format,
                 base_url=excluded.base_url,
                 api_key=excluded.api_key,
                 enabled=excluded.enabled,
                 capabilities_json=excluded.capabilities_json,
                 extra_headers_json=excluded.extra_headers_json,
                 pricing_url=excluded.pricing_url,
                 cny_per_usd=excluded.cny_per_usd,
                 pricing_group=excluded.pricing_group,
                 prefer_async=excluded.prefer_async,
                 models_json=excluded.models_json,
                 catalog_json=excluded.catalog_json,
                 image_api_compatibility=excluded.image_api_compatibility,
                 provider_group=excluded.provider_group,
                 endpoint_urls_json=excluded.endpoint_urls_json,
                 endpoint_mode=excluded.endpoint_mode,
                 proxy_url=excluded.proxy_url,
                 proxy_mode=excluded.proxy_mode,
                 keep_original_image=excluded.keep_original_image,
                 updated_at=datetime('now','localtime')""",
            (
                provider['id'],
                provider.get('name') or '',
                provider.get('iconUrl') or '',
                provider.get('homepageUrl') or '',
                provider.get('providerType') or 'openai-compatible',
                provider.get('authType') or 'bearer',
                provider.get('apiFormat') or 'openai',
                provider.get('baseUrl') or '',
                provider.get('apiKey') or '',
                1 if provider.get('enabled', True) else 0,
                json.dumps(provider.get('capabilities') or {}, ensure_ascii=False),
                json.dumps(provider.get('extraHeaders') or {}, ensure_ascii=False),
                provider.get('pricingUrl') or '',
                float(provider.get('cnyPerUsd') or 0),
                provider.get('pricingGroup') or '',
                1 if provider.get('preferAsyncImageEndpoint') else 0,
                json.dumps(provider.get('models') or [], ensure_ascii=False),
                json.dumps(provider.get('catalog') or {}, ensure_ascii=False),
                created_at or datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                provider.get('imageApiCompatibility') or 'auto',
                provider.get('providerGroup') or '',
                # `endpoint_urls_json` / `endpoint_mode` / `proxy_url` are kept
                # in the schema but are no longer *read*:
                #
                #   • the endpoint list and its selection mode are session
                #     state on the client (OpenTu's `customEndpointOptions`
                #     and `endpointSelectionMode`), so they are never
                #     persisted;
                #   • the proxy has two positions only — 「直连」 and
                #     「跟随系统」 — and the hand-written proxy address that
                #     `proxy_url` held has no field to enter it any more.
                #
                # The values written here are the empty defaults, so a stale
                # address from an older database is cleared the next time the
                # channel is saved. The columns themselves are not dropped —
                # this project only ever adds columns, never removes them.
                json.dumps(provider.get('endpointUrls') or [], ensure_ascii=False),
                provider.get('endpointMode') or 'auto',
                provider.get('proxyUrl') or '',
                provider.get('proxyMode') or 'system',
                1 if provider.get('keepOriginalImage') else 0,
            ),
        )
        self.conn.commit()
        return self.get_provider(provider['id'])

    def delete_provider(self, provider_id):
        # The built-in default channel is the library's floor: the preset
        # routes resolve through it, and it is OpenTu's managed
        # LEGACY_DEFAULT_PROVIDER_PROFILE_ID (provider-toggle-utils.ts:19-24)
        # which the settings dialog refuses to delete. The other built-in
        # Tuzi profiles and every `tuzi-managed-*` profile are managed for
        # the same reason. Refuse here too, so the rule holds for every
        # caller of the store.
        provider_id = str(provider_id or '')
        if (provider_id in BUILT_IN_PROVIDER_IDS
                or provider_id.startswith(TUZI_MANAGED_PROVIDER_PREFIX)):
            return False
        cursor = self.conn.execute("DELETE FROM providers WHERE id=?", (provider_id,))
        self.conn.commit()
        return cursor.rowcount > 0

    # ── Model presets (OpenTu model preset store) ─────────────────────────

    # Exposed as class attributes for callers (the gallery endpoints reference
    # these); the canonical values live at module scope.
    DEFAULT_PRESET_ID = DEFAULT_PRESET_ID
    DEFAULT_PRESET_NAME = DEFAULT_PRESET_NAME

    # The managed provider profiles (OpenTu provider-toggle-utils.ts:10-24).
    # The default channel and the Tuzi-managed account profiles are owned by
    # the app: they cannot be deleted and their enable switch is disabled.
    DEFAULT_PROVIDER_ID = DEFAULT_PROVIDER_ID
    TUZI_MANAGED_PROVIDER_PREFIX = TUZI_MANAGED_PROVIDER_PREFIX
    BUILT_IN_PROVIDER_IDS = BUILT_IN_PROVIDER_IDS

    @classmethod
    def _is_default_preset(cls, preset_id):
        return preset_id == DEFAULT_PRESET_ID

    @staticmethod
    def _preset_row_to_dict(row):
        return {
            'id': row[0],
            'name': row[1],
            'imageRoute': row[2] or '',
            'videoRoute': row[3] or '',
            'textRoute': row[4] or '',
            'segmentRoute': row[7] or '' if len(row) > 7 else '',
            'active': bool(row[5]),
            'createdAt': row[6],
            # Surfaced so the frontend can label it 系统预设 and disable 删除预设.
            'builtin': row[0] == DEFAULT_PRESET_ID,
        }

    _PRESET_COLUMNS = (
        "id, name, image_route, video_route, text_route, active, created_at, segment_route"
    )

    def list_presets(self):
        """All model presets, with a guaranteed current one.

        OpenTu's `getActiveInvocationPresetInternal`
        (settings-manager.ts:1838-1853) falls back through
        ``activePresetId`` → the preset flagged ``isDefault`` → the first
        preset, so there is ALWAYS a current route set. Magpie keeps the
        same guarantee: when no row carries the active flag — which happens
        if the user deleted the active preset, or the default preset was
        deactivated by a partial update — the built-in 「默认方案」 takes
        over as the current one.

        The repair is applied to the returned copies only; the stored rows
        are left alone so the flag can still be corrected by the next
        explicit activation.
        """
        rows = self.conn.execute(
            f"SELECT {self._PRESET_COLUMNS} FROM provider_presets ORDER BY created_at, rowid"
        ).fetchall()
        presets = [self._preset_row_to_dict(row) for row in rows]
        if presets and not any(p.get("active") for p in presets):
            for preset in presets:
                if preset.get("builtin"):
                    preset["active"] = True
                    break
        return presets

    def seed_default_preset(self):
        """Ensure the built-in 「默认方案」 exists.

        Called on every startup. A fresh library gets the preset created and
        marked active so the model-preset view is never empty and generation
        always resolves to *some* route set. An existing library keeps whatever
        the user has configured: the seed only inserts when the row is absent
        and only claims `active` when no preset is active at all, so a user who
        deleted it does not get it silently recreated mid-session with routes
        they deliberately cleared.

        The seeded text route starts at the built-in default text model, so
        the conversation assistant has a working model from the very first
        launch without the user having to pick one in 设置 → 模型预设.
        """
        existing = self.get_preset(self.DEFAULT_PRESET_ID)
        if existing:
            # The row already exists — keep whatever the user configured. The
            # only thing worth repairing is the active flag: a library where
            # NO preset is active has no text route at all, so the global
            # default text model falls back to the bare constant instead of
            # the preset the user configured. Re-activating the built-in
            # preset restores that link.
            if not existing.get("active") and not self._has_active_preset():
                return self.set_active_preset(self.DEFAULT_PRESET_ID)
            return existing
        any_active = self._has_active_preset()
        return self.upsert_preset({
            'id': self.DEFAULT_PRESET_ID,
            'name': self.DEFAULT_PRESET_NAME,
            # The image and text routes start at the built-in default models,
            # so both the composer and the conversation assistant have a
            # working model from the very first launch. They are stored as
            # BARE model names: the channel is resolved at runtime, and
            # promoted to `channelId::model` once a provider offers it.
            'imageRoute': _default_image_model(),
            'videoRoute': '',
            'textRoute': _default_text_model(),
            'segmentRoute': 'gemini-3.5-flash-lite',
            'active': 1 if not any_active else 0,
        })

    def _has_active_preset(self):
        """Whether some preset is currently the active one."""
        return self.conn.execute(
            "SELECT 1 FROM provider_presets WHERE active=1 LIMIT 1"
        ).fetchone() is not None

    def get_preset(self, preset_id):
        row = self.conn.execute(
            f"SELECT {self._PRESET_COLUMNS} FROM provider_presets WHERE id=?", (preset_id,)
        ).fetchone()
        return self._preset_row_to_dict(row) if row else None

    def upsert_preset(self, preset):
        """Insert or update a model preset. Only one preset is active.

        The ``active`` flag is only touched when the caller states it
        explicitly (the key is present in the payload). Saving a preset's
        routes must NOT silently deactivate it: the frontend saves the name
        and the three routes without repeating ``active``, and treating the
        missing key as ``False`` dropped the active preset out of the
        catalogue — which in turn made its text route stop being the global
        default text model.
        """
        preset_id = preset.get('id') or f"preset-{uuid.uuid4().hex[:12]}"
        existing = self.get_preset(preset_id)
        if 'active' in preset:
            active = 1 if preset.get('active') else 0
        else:
            # Keep whatever the stored row already had.
            active = 1 if (existing and existing.get('active')) else 0
        if active:
            self.conn.execute("UPDATE provider_presets SET active=0 WHERE id<>?", (preset_id,))
        created_at = existing['createdAt'] if existing else None
        self.conn.execute(
            """INSERT INTO provider_presets
               (id, name, image_route, video_route, text_route, active, created_at, segment_route)
               VALUES (?,?,?,?,?,?,?,?)
               ON CONFLICT(id) DO UPDATE SET
                 name=excluded.name,
                 image_route=excluded.image_route,
                 video_route=excluded.video_route,
                 text_route=excluded.text_route,
                 active=excluded.active,
                 segment_route=excluded.segment_route""",
            (
                preset_id,
                preset.get('name') or '未命名预设',
                preset.get('imageRoute') or '',
                preset.get('videoRoute') or '',
                preset.get('textRoute') or '',
                active,
                created_at or datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                preset.get('segmentRoute') or '',
            ),
        )
        self.conn.commit()
        return self.get_preset(preset_id)

    def set_active_preset(self, preset_id):
        """Make one preset the active one (and deactivate the rest)."""
        self.conn.execute("UPDATE provider_presets SET active=0")
        if preset_id:
            self.conn.execute("UPDATE provider_presets SET active=1 WHERE id=?", (preset_id,))
        self.conn.commit()
        return self.get_preset(preset_id)

    def delete_preset(self, preset_id):
        # The built-in preset is the library's floor: deleting it would leave
        # the preset catalogue (and therefore the active route set) empty.
        if self._is_default_preset(preset_id):
            return False
        cursor = self.conn.execute("DELETE FROM provider_presets WHERE id=?", (preset_id,))
        self.conn.commit()
        return cursor.rowcount > 0

    # ── Pricing cache (OpenTu model-pricing-service cache) ────────────────

    def get_pricing_cache(self, provider_id):
        row = self.conn.execute(
            "SELECT provider_id, payload_json, fetched_at, source_signature "
            "FROM pricing_cache WHERE provider_id=?", (provider_id,)
        ).fetchone()
        if not row:
            return None
        return {
            'providerId': row[0],
            'payloadJson': row[1] or '{}',
            'fetchedAt': row[2] or 0,
            'sourceSignature': row[3] or '',
        }

    def upsert_pricing_cache(self, provider_id, payload, source_signature=''):
        self.conn.execute(
            """INSERT INTO pricing_cache
               (provider_id, payload_json, fetched_at, source_signature)
               VALUES (?,?,?,?)
               ON CONFLICT(provider_id) DO UPDATE SET
                 payload_json=excluded.payload_json,
                 fetched_at=excluded.fetched_at,
                 source_signature=excluded.source_signature""",
            (
                provider_id,
                json.dumps(payload or {}, ensure_ascii=False),
                int(time.time() * 1000),
                source_signature or '',
            ),
        )
        self.conn.commit()
        return self.get_pricing_cache(provider_id)

    def delete_pricing_cache(self, provider_id):
        cursor = self.conn.execute(
            "DELETE FROM pricing_cache WHERE provider_id=?", (provider_id,)
        )
        self.conn.commit()
        return cursor.rowcount > 0

    # ── Tasks (OpenTu task queue) ──────────────────────────────────────────

    @staticmethod
    def _task_row_to_dict(row):
        def _json(raw, fallback):
            if not raw:
                return fallback
            try:
                return json.loads(raw)
            except (ValueError, TypeError):
                return fallback

        return {
            'id': row[0],
            'type': row[1],
            'status': row[2],
            'phase': row[3],
            'prompt': row[4] or '',
            'model': row[5] or '',
            'providerId': row[6] or '',
            'providerName': row[7] or '',
            'baseUrl': row[8] or '',
            'apiFormat': row[9] or 'openai',
            'params': _json(row[10], {}),
            'result': _json(row[11], None),
            'error': row[12] or '',
            'progress': row[13] or 0,
            'imageId': row[14],
            'folderId': row[15],
            'archived': bool(row[16]),
            'createdAt': row[17],
            'startedAt': row[18],
            'completedAt': row[19],
            'workflowId': row[20] or '',
            'workflowStepId': row[21] or '',
            'batchId': row[22] or '',
            'batchIndex': row[23] or 0,
            'batchTotal': row[24] or 0,
            'globalIndex': row[25] or 0,
            'remoteId': row[26] or '',
            'errorCode': row[27] or '',
            'executionToken': row[28] or '',
            'errorDetails': _json(row[29], {}),
            'requestId': row[30] or '',
        }

    _TASK_COLUMNS = (
        "id, type, status, phase, prompt, model, provider_id, provider_name, "
        "base_url, api_format, params_json, result_json, error, progress, "
        "image_id, folder_id, archived, created_at, started_at, completed_at, "
        "workflow_id, workflow_step_id, batch_id, batch_index, batch_total, "
        "global_index, remote_id, error_code, execution_token, error_details_json, "
        "request_id"
    )

    def create_task(self, task):
        self.conn.execute(
            """INSERT INTO tasks
               (id, type, status, phase, prompt, model, provider_id, provider_name,
                base_url, api_format, params_json, result_json, error, progress,
                image_id, folder_id, archived, created_at, started_at, completed_at,
                workflow_id, workflow_step_id, batch_id, batch_index, batch_total,
                global_index, remote_id, error_code, execution_token,
                error_details_json, request_id)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                task['id'],
                task.get('type') or 'image',
                task.get('status') or 'pending',
                task.get('phase') or 'submitting',
                task.get('prompt') or '',
                task.get('model') or '',
                task.get('providerId') or '',
                task.get('providerName') or '',
                task.get('baseUrl') or '',
                task.get('apiFormat') or 'openai',
                json.dumps(task.get('params') or {}, ensure_ascii=False),
                json.dumps(task.get('result'), ensure_ascii=False) if task.get('result') is not None else '',
                task.get('error') or '',
                int(task.get('progress') or 0),
                task.get('imageId'),
                task.get('folderId'),
                1 if task.get('archived') else 0,
                task.get('createdAt') or datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                task.get('startedAt'),
                task.get('completedAt'),
                task.get('workflowId') or '',
                task.get('workflowStepId') or '',
                task.get('batchId') or '',
                int(task.get('batchIndex') or 0),
                int(task.get('batchTotal') or 0),
                int(task.get('globalIndex') or 0),
                task.get('remoteId') or '',
                task.get('errorCode') or '',
                task.get('executionToken') or '',
                json.dumps(task.get('errorDetails') or {}, ensure_ascii=False),
                task.get('requestId') or '',
            ),
        )
        self.conn.commit()
        return self.get_task(task['id'])

    def update_task(self, task_id, **fields):
        allowed = {
            'type', 'status', 'phase', 'prompt', 'model', 'provider_id', 'provider_name',
            'base_url', 'api_format', 'params_json', 'result_json', 'error', 'progress',
            'image_id', 'folder_id', 'archived', 'started_at', 'completed_at',
            'workflow_id', 'workflow_step_id', 'batch_id', 'batch_index', 'batch_total',
            'global_index', 'remote_id', 'error_code', 'execution_token',
            'error_details_json', 'request_id',
        }
        assignments = []
        values = []
        for key, value in fields.items():
            column = key if key in allowed else None
            if column is None:
                continue
            assignments.append(f"{column}=?")
            values.append(value)
        if not assignments:
            return self.get_task(task_id)
        values.append(task_id)
        self.conn.execute(
            f"UPDATE tasks SET {', '.join(assignments)} WHERE id=?", values
        )
        self.conn.commit()
        return self.get_task(task_id)

    def get_task(self, task_id):
        row = self.conn.execute(
            f"SELECT {self._TASK_COLUMNS} FROM tasks WHERE id=?", (task_id,)
        ).fetchone()
        return self._task_row_to_dict(row) if row else None

    def list_tasks(self, status=None, include_archived=False, limit=200,
                   archived_only=False, statuses=None):
        """List the tasks, newest first.

        ``archived_only`` returns the archived tasks *alone* — that is what
        the 「历史」 tab needs. Asking for ``include_archived=True`` instead
        returns the archived *and* the live tasks mixed together, ordered by
        creation date, so the archived ones get pushed out of the limit:
        with 681 archived and 101 live tasks a limit of 200 would show the
        oldest archived rows and hide the newest ones.

        ``statuses`` is a list of statuses to include (OR). The watchdog
        uses it to ask for **only** the tasks that can time out — asking
        for everything and filtering in Python meant pulling 500 rows of
        finished tasks off the disk every ten seconds for nothing.
        """
        clauses = []
        values = []
        if status and status != 'all':
            clauses.append("status=?")
            values.append(status)
        if statuses:
            wanted = [s for s in statuses if s]
            if wanted:
                clauses.append(
                    "status IN (%s)" % ",".join("?" * len(wanted))
                )
                values.extend(wanted)
        if archived_only:
            clauses.append("archived=1")
        elif not include_archived:
            clauses.append("archived=0")
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        values.append(limit)
        rows = self.conn.execute(
            f"SELECT {self._TASK_COLUMNS} FROM tasks {where} "
            "ORDER BY created_at DESC, rowid DESC LIMIT ?",
            values,
        ).fetchall()
        return [self._task_row_to_dict(row) for row in rows]

    def count_tasks(self, status=None):
        if status and status != 'all':
            row = self.conn.execute(
                "SELECT COUNT(*) FROM tasks WHERE status=? AND archived=0", (status,)
            ).fetchone()
        else:
            row = self.conn.execute(
                "SELECT COUNT(*) FROM tasks WHERE archived=0").fetchone()
        return row[0] if row else 0

    def _resync_task_counts(self):
        """Rebuild the counter table from the tasks table.

        The counters are maintained by triggers, so they are correct as
        long as every write goes through SQL — which it does. This is the
        safety net: it is called when the library is opened (so an older
        library gets its numbers filled in) and whenever the counters are
        found to disagree with the rows.
        """
        try:
            self.conn.execute("DELETE FROM task_counts")
            self.conn.execute(
                "INSERT INTO task_counts(status, archived, n) "
                "SELECT status, archived, COUNT(*) FROM tasks GROUP BY status, archived"
            )
            self.conn.commit()
        except sqlite3.Error:
            pass

    def count_tasks_by_status(self):
        """Count the tasks per tab.

        The counters of the queue panel must not be limited to the rows the
        browser happens to have loaded: the browser asks for at most
        ``limit`` tasks, so a local tally would report the size of the
        *page* and not the size of the *queue*.

        The archived tasks are counted apart from the live ones — they live
        on the 「历史」 tab, and the live ones on the other four.

        The numbers come from ``task_counts``, a small table that SQLite
        keeps up to date with triggers. The old way was a grouped scan of
        the whole tasks table — and this function is called on **every**
        task event, so 20 concurrent tasks meant dozens of full-table
        scans per second for numbers that had not changed.

        Returns ``(by_status, archived)`` where ``by_status`` maps a status
        onto the number of *live* (not archived) tasks in it.
        """
        rows = self.conn.execute(
            "SELECT status, archived, n FROM task_counts"
        ).fetchall()
        by_status = {}
        archived = 0
        for status, is_archived, count in rows:
            if is_archived:
                archived += count
                continue
            by_status[status] = by_status.get(status, 0) + count
        return by_status, archived

    def delete_task(self, task_id):
        cursor = self.conn.execute("DELETE FROM tasks WHERE id=?", (task_id,))
        self.conn.commit()
        return cursor.rowcount > 0

    def delete_tasks(self, task_ids):
        """Delete several tasks at once (OpenTu ``batchDeleteTasks``)."""
        ids = [tid for tid in (task_ids or []) if tid]
        if not ids:
            return 0
        placeholders = ",".join("?" for _ in ids)
        cursor = self.conn.execute(
            f"DELETE FROM tasks WHERE id IN ({placeholders})", ids
        )
        self.conn.commit()
        return cursor.rowcount

    def clear_tasks_by_status(self, statuses):
        """Remove every task in one of ``statuses`` (OpenTu clear*Tasks).

        The ids of the removed rows come back with the count, so the caller
        can tell the browser exactly which tasks disappeared. That matters
        because the event bus replays its history to every browser that
        (re)connects: without the ids, a stale ``taskFailed`` frame from
        before the clear would be replayed on the next page load and the
        browser would put the deleted task back into the queue.
        """
        wanted = [s for s in (statuses or []) if s]
        if not wanted:
            return 0, []
        placeholders = ",".join("?" for _ in wanted)
        rows = self.conn.execute(
            f"SELECT id FROM tasks WHERE status IN ({placeholders})", wanted
        ).fetchall()
        ids = [row[0] for row in rows]
        if not ids:
            return 0, []
        id_placeholders = ",".join("?" for _ in ids)
        self.conn.execute(
            f"DELETE FROM tasks WHERE id IN ({id_placeholders})", ids
        )
        self.conn.commit()
        return len(ids), ids

    def list_tasks_by_ids(self, task_ids):
        """Fetch a specific set of tasks, newest first."""
        ids = [tid for tid in (task_ids or []) if tid]
        if not ids:
            return []
        placeholders = ",".join("?" for _ in ids)
        rows = self.conn.execute(
            f"SELECT {self._TASK_COLUMNS} FROM tasks WHERE id IN ({placeholders}) "
            "ORDER BY created_at DESC, rowid DESC",
            ids,
        ).fetchall()
        return [self._task_row_to_dict(row) for row in rows]

    def list_tasks_by_image(self, image_id):
        """Every task that produced ``image_id`` (newest first)."""
        rows = self.conn.execute(
            f"SELECT {self._TASK_COLUMNS} FROM tasks WHERE image_id=? "
            "ORDER BY created_at DESC, rowid DESC",
            (image_id,),
        ).fetchall()
        return [self._task_row_to_dict(row) for row in rows]

    def list_batch_tasks(self, batch_id):
        """Every task that belongs to ``batch_id``, ordered by slot index.

        This is the server-side counterpart of OpenTu's ``batchId`` /
        ``batchIndex`` linkage: a batch is a group of tasks that were
        submitted together and therefore finish (or fail) together.
        """
        if not batch_id:
            return []
        rows = self.conn.execute(
            f"SELECT {self._TASK_COLUMNS} FROM tasks WHERE batch_id=? "
            "ORDER BY global_index ASC, batch_index ASC, created_at ASC",
            (batch_id,),
        ).fetchall()
        return [self._task_row_to_dict(row) for row in rows]

    def list_workflow_tasks(self, workflow_id):
        """Every task that belongs to ``workflow_id``, in creation order."""
        if not workflow_id:
            return []
        rows = self.conn.execute(
            f"SELECT {self._TASK_COLUMNS} FROM tasks WHERE workflow_id=? "
            "ORDER BY global_index ASC, batch_index ASC, created_at ASC",
            (workflow_id,),
        ).fetchall()
        return [self._task_row_to_dict(row) for row in rows]

    def archive_old_tasks(self, max_retained=100):
        """Mark terminal tasks beyond the retention limit as archived (OpenTu parity).

        The ids of the archived rows come back with the count, so the
        caller can tell the browser that they moved over to the 「历史」
        tab — otherwise the counter of that tab would only catch up with
        the next poll.
        """
        rows = self.conn.execute(
            "SELECT id FROM tasks WHERE archived=0 AND status IN ('completed','failed','cancelled') "
            "AND image_id IS NOT NULL "
            "ORDER BY created_at DESC, rowid DESC"
        ).fetchall()
        stale = [row[0] for row in rows[max_retained:]]
        if not stale:
            return 0, []
        self.conn.executemany(
            "UPDATE tasks SET archived=1 WHERE id=?", [(tid,) for tid in stale]
        )
        self.conn.commit()
        return len(stale), stale
