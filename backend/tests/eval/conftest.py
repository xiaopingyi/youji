"""评测目录的测试环境：路径注入 + 数据目录隔离。

评测会写出上下文存档（gzip），必须落到临时目录，
不能污染开发者本机的 ~/.ops-agent。
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
from pathlib import Path

import pytest

EVAL_DIR = Path(__file__).resolve().parent
TESTS_DIR = EVAL_DIR.parent

# pytest 的 prepend 导入模式下，只有首个测试模块所在目录会进 sys.path；
# 这里显式补上 tests/，保证 `from fakes import FakeRepo` 在任何执行顺序下都成立。
for _path in (str(TESTS_DIR), str(EVAL_DIR)):
    if _path not in sys.path:
        sys.path.insert(0, _path)


@pytest.fixture(scope="session", autouse=True)
def isolated_data_dir() -> Path:
    """把 OPS_AGENT_DATA_DIR 指向临时目录，避免评测往用户目录写存档。"""
    data_dir = Path(tempfile.mkdtemp(prefix="ops-agent-eval-"))
    previous = os.environ.get("OPS_AGENT_DATA_DIR")
    os.environ["OPS_AGENT_DATA_DIR"] = str(data_dir)
    yield data_dir
    shutil.rmtree(data_dir, ignore_errors=True)
    if previous is None:
        os.environ.pop("OPS_AGENT_DATA_DIR", None)
    else:
        os.environ["OPS_AGENT_DATA_DIR"] = previous
