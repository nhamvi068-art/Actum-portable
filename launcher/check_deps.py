#!/usr/bin/env python3
"""检查 Magpie 的运行时依赖是否齐全。

给 launcher\\setup.ps1 与 launcher\\bootstrap.cmd 的诊断功能用。

用法::

    python launcher/check_deps.py

输出：

* 全部齐全 —— 打印 ``OK``
* 有缺失   —— 打印用 ``|`` 分隔的模块名列表
* 列表本身读不出来 —— 什么都不打印，退出码非 0（调用方会当成
  「还没装好」，走安装流程）

**为什么用哨兵值 "OK"**：PowerShell 里空字符串是 falsy，
"什么都没缺" 会被读成 "检查根本没跑"。所以这里必须显式给个标记。

**这里不再自己列模块**：依赖清单的唯一真相是 ``magpie/doctor.py`` 的
``RUNTIME_MODULES`` —— 阶段三.1 之后 ``magpie doctor``、这个脚本和
``scripts/doctor.sh`` 检的是同一批东西。改依赖只改一处。
"""

import os
import sys

# 让 ``magpie`` 包可导入 —— 这个脚本可能被从任意目录调用。
_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

try:
    from magpie.doctor import missing_runtime_modules
except Exception:
    # The dependency list itself could not be read. Printing nothing
    # (and failing) is the honest answer: the caller then falls back to
    # the install path. Guessing a list here would create a *second*
    # source of truth — exactly what this refactor removes.
    def missing_runtime_modules():
        raise RuntimeError("magpie.doctor 不可用")


def main() -> int:
    try:
        missing = missing_runtime_modules()
    except Exception:
        return 1
    print("OK" if not missing else "|".join(missing))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
