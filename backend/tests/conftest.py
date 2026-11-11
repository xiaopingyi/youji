"""测试环境：默认注册运维与工作区扩展；评测开关与默认跳过。

评测（``tests/eval``）默认不跑：它验证的是"Agent 行为是否变坏"，
不是"实现是否符合预期"，且 nightly/live 模式会消耗真实 token。
CI 里用 ``-m "not eval"`` 或默认行为跑单测，用 ``--run-eval`` 跑评测。
"""

from __future__ import annotations

import pytest


def pytest_addoption(parser: pytest.Parser) -> None:
    group = parser.getgroup("eval", "Agent 行为评测")
    group.addoption(
        "--run-eval",
        action="store_true",
        default=False,
        help="执行 tests/eval 下的行为评测用例（默认跳过）",
    )
    group.addoption(
        "--eval-live",
        action="store_true",
        default=False,
        help="用真实模型跑评测（消耗 token，需要 OPS_AGENT_BASE_URL/MODEL）",
    )
    group.addoption(
        "--eval-record",
        action="store_true",
        default=False,
        help="live 模式下把真实轨迹写回用例文件",
    )
    group.addoption(
        "--eval-category",
        default="",
        help="只跑某一类用例：normal/boundary/adversarial/overlong",
    )
    group.addoption(
        "--eval-report",
        default="",
        help="把评测汇总表写到指定文件",
    )


def pytest_collection_modifyitems(
    config: pytest.Config, items: list[pytest.Item]
) -> None:
    if config.getoption("--run-eval"):
        return
    skip = pytest.mark.skip(reason="行为评测默认跳过，用 --run-eval 执行")
    for item in items:
        # 只认显式标记，不能按路径关键字判断：tests/eval 目录本身就会成为 keyword。
        if item.get_closest_marker("eval") is not None:
            item.add_marker(skip)


@pytest.fixture(autouse=True)
def _register_default_extensions():
    from ops_agent.extensions import register_default_extensions

    register_default_extensions()
    yield
    register_default_extensions()


@pytest.fixture(autouse=True)
def _isolated_settings_file(tmp_path, monkeypatch):
    """配置写入测试一律落到临时目录，避免改动真实的 ~/.ops-agent/settings.json。"""

    monkeypatch.setenv("OPS_AGENT_SETTINGS_FILE", str(tmp_path / "settings.json"))
