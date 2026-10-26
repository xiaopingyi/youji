"""行为评测用例：默认跳过，用 ``pytest -m eval --run-eval`` 执行。

replay 模式零成本，验证"给定同一份模型轨迹，系统行为没有漂移"；
``--eval-live`` 用真实模型重跑，验证"模型是否还选得对工具"。
"""

from __future__ import annotations

from pathlib import Path

import pytest

import harness

pytestmark = pytest.mark.eval

CASES = harness.load_cases()
RESULTS: list[tuple[harness.EvalCase, harness.CaseResult, list[str], list[str]]] = []


def _write_report(path_text: str) -> None:
    if not path_text:
        return
    Path(path_text).write_text(harness.format_report(RESULTS), encoding="utf-8")


def _detail(case: harness.EvalCase, result: harness.CaseResult) -> str:
    lines = [
        f"用例：{case.id}（{case.category}）",
        f"问题：{case.question[:120]}",
        f"运行状态：{result.status}  错误：{result.error or '无'}",
        f"实际执行工具：{result.executed_names}",
        f"审批：{result.approvals}",
        f"被拒工具：{result.denied}",
        f"模型调用：{result.model_calls} 次，最大上下文约 {result.max_prompt_tokens} tokens",
        f"回答：{(result.answer or '')[:400]}",
    ]
    return "\n".join(lines)


@pytest.mark.parametrize("case", CASES, ids=[case.id for case in CASES])
def test_eval_case(case: harness.EvalCase, request: pytest.FixtureRequest) -> None:
    category = request.config.getoption("--eval-category") or ""
    if category and case.category != category:
        pytest.skip(f"只跑 {category} 类")

    live = bool(request.config.getoption("--eval-live"))
    if live and not harness._live_env_ready():
        pytest.skip("live 模式需要 OPS_AGENT_BASE_URL 与 OPS_AGENT_MODEL")

    client = None
    if live:
        inner = harness.build_live_client(harness.build_settings(case, live=True))
        client = harness.RecordingClient(inner)

    result = harness.run_case(case, client=client, live=live)
    hard, soft = harness.check(case, result, live=live)
    RESULTS.append((case, result, hard, soft))
    _write_report(request.config.getoption("--eval-report"))

    if request.config.getoption("--eval-record") and isinstance(
        client, harness.RecordingClient
    ):
        assert case.source_path is not None
        harness.rewrite_case_turns(case.source_path, case.id, client.turns)

    if hard:
        pytest.fail("\n".join(hard) + "\n\n" + _detail(case, result), pytrace=False)
