"""在真实 SQLite 仓储上跑全部评测用例——防止 FakeRepo 与真实仓储漂移。

其余评测用例都跑在内存版 FakeRepo 上（快、无副作用），但 Fake 终究是 Fake：
事件落库、审批状态机、脱敏、上下文存档在真实仓储上可能有不同行为。
这里把**全部用例**在真库上再跑一遍；不调模型、不花钱，跟单测一起在 PR 里跑。
"""

from __future__ import annotations

from pathlib import Path

import pytest

import harness

from core.db import init_db, make_engine, make_session_factory
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository

ALL_CASES = harness.load_cases()


def make_sqlite_repo(tmp_path: Path) -> SqlRepository:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'eval.db'}",
        storage="local",
        model="eval-model",
        target_hosts=("xinjiapo", "tokyo"),
        restartable_services=("ops-agent-demo.service",),
    )
    engine = make_engine(settings)
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


@pytest.mark.parametrize("case", ALL_CASES, ids=[case.id for case in ALL_CASES])
def test_eval_case_runs_on_real_sqlite_repo(
    case: harness.EvalCase, tmp_path: Path
) -> None:
    repo = make_sqlite_repo(tmp_path)

    result = harness.run_case(case, repo=repo)
    hard, _soft = harness.check(case, result)

    detail = (
        f"\n用例 {case.id}\n状态 {result.status} 错误 {result.error}\n"
        f"执行 {result.executed_names}\n审批 {result.approvals} 被拒 {result.denied}\n"
        f"事件 {result.events}\n回答 {(result.answer or '')[:200]}"
    )
    assert hard == [], "\n".join(hard) + detail
