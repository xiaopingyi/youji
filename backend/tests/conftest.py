"""测试环境：默认注册运维与工作区扩展。

核心模块不再 import ``ops_agent``，因此测试必须显式完成装配；
产品入口（api/cli/worker）通过 ``ops_agent`` 包导入完成同样的注册。
"""

from __future__ import annotations

import pytest


@pytest.fixture(autouse=True)
def _register_default_extensions():
    from ops_agent.extensions import register_default_extensions

    register_default_extensions()
    yield
    register_default_extensions()
