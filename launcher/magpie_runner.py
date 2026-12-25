#!/usr/bin/env python3
"""Magpie 启动器内部的 Python 引导脚本。

**为什么需要这个文件**

Magpie 的静态资源（templates/ 和 static/）用 ``Path(__file__)`` 相对定位，
所以 ``magpie`` 包必须在 ``sys.path`` 上，服务才能跑起来。

对普通 Python 来说这不是问题：``PYTHONPATH`` 环境变量 + ``python -m`` 都会
把项目根加进 ``sys.path``。但 **embeddable Python 是个例外** —— 它带一个
``python312._pth`` 文件，那个文件会**完全接管** ``sys.path``：

  * ``PYTHONPATH`` 被无视
  * 当前工作目录（cwd）也不在 ``sys.path`` 上

也就是说，在 embeddable Python 上直接 ``python -m magpie.gallery`` 会报
``ModuleNotFoundError: No module named 'magpie'``，而且怎么 ``cd`` 都没用。

本脚本在导入 ``magpie`` 之前把项目根显式塞进 ``sys.path``，这样
**普通 Python 和 embeddable Python 走的是同一条路径**，启动器不用区分。

用法::

    python launcher/magpie_runner.py <module> [args...]

例如::

    python launcher/magpie_runner.py magpie.gallery --lib D:\\Magpie --port 8899
    python launcher/magpie_runner.py magpie.cli init D:\\Magpie
"""

import os
import sys

# 不要在项目目录里写 __pycache__。
# 这样整个项目文件夹可以放在只读介质上（U 盘、共享盘），
# 而不会让 Python 因为写不了字节码而报错。
os.environ.setdefault("PYTHONDONTWRITEBYTECODE", "1")
sys.dont_write_bytecode = True

# 项目根 = 本文件所在目录的上一级。
# 用 __file__ 而不是 cwd —— embeddable Python 下 cwd 靠不住。
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 已经在了就别重复插入（重复会让 import 变慢，而且会掩盖路径问题）。
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: magpie_runner.py <module> [args...]", file=sys.stderr)
        return 2

    module_name = sys.argv[1]
    # 把 module 变成 sys.argv[1]，这样被调用的模块 argparse 看到的
    # 参数跟直接 `python -m <module>` 完全一样。
    sys.argv = [module_name] + sys.argv[2:]

    try:
        module = __import__(module_name, fromlist=["__name__"])
    except ImportError as exc:
        print(f"无法导入模块 {module_name}: {exc}", file=sys.stderr)
        return 1

    # 被调用的模块可能用 `if __name__ == "__main__"` 包了入口，
    # 也可能只暴露一个 main() 函数 —— 两种都支持。
    if hasattr(module, "main") and callable(module.main):
        result = module.main()
        return int(result) if isinstance(result, int) else 0

    if hasattr(module, "__main__"):
        return 0

    print(f"模块 {module_name} 没有可执行的入口", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
