"""审批超时后运行必须收尾，不能永久停在等待审批。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import create_engine, update

from core.db import init_db, make_session_factory
from core.db.models.conversation import ApprovalRecord, RunEventRecord
from ops_agent.repo import SqlRepository
from ops_agent.worker import expire_stale_approvals, fail_stalled_runs


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def test_expire_stale_approval_finishes_run() -> None:
    repo = _repo()
    session = repo.create_session("审批超时")
    run = repo.create_run(session.id, "检查磁盘")
    repo.update_run_status(run.id, "waiting_approval")
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-1",
        tool_name="run_shell",
        arguments={"command": "df -h"},
        summary="执行 df -h",
    )
    with repo._sf() as db:
        db.execute(
            update(ApprovalRecord)
            .where(ApprovalRecord.id == approval.id)
            .values(expires_at=datetime.now(timezone.utc) - timedelta(minutes=5))
        )
        db.commit()

    assert expire_stale_approvals(repo) == 1
    assert repo.get_run(run.id).status == "failed"
    assert repo.get_approval(approval.id).status == "expired"
    assert any(
        event.kind == "error" for event in repo.list_events(run.id)
    )


def test_fresh_approval_is_left_alone() -> None:
    repo = _repo()
    session = repo.create_session("等待审批")
    run = repo.create_run(session.id, "重启服务")
    repo.update_run_status(run.id, "waiting_approval")
    repo.ensure_approval(
        run_id=run.id,
        call_id="call-2",
        tool_name="run_shell",
        arguments={"command": "systemctl restart nginx"},
        summary="重启 nginx",
    )

    assert expire_stale_approvals(repo) == 0
    assert repo.get_run(run.id).status == "waiting_approval"


def test_stalled_running_run_is_failed() -> None:
    repo = _repo()
    session = repo.create_session("卡住的运行")
    run = repo.create_run(session.id, "检查磁盘")
    repo.update_run_status(run.id, "running")
    repo.append_event(run.id, "status", {"status": "running"})
    with repo._sf() as db:
        db.execute(
            update(RunEventRecord)
            .where(RunEventRecord.run_id == run.id)
            .values(created_at=datetime.now(timezone.utc) - timedelta(minutes=30))
        )
        db.commit()

    assert fail_stalled_runs(repo, stale_seconds=600) == 1
    assert repo.get_run(run.id).status == "failed"
    assert any(event.kind == "error" for event in repo.list_events(run.id))


def test_fresh_running_run_is_left_alone() -> None:
    repo = _repo()
    session = repo.create_session("执行中")
    run = repo.create_run(session.id, "重启服务")
    repo.update_run_status(run.id, "running")
    repo.append_event(run.id, "status", {"status": "running"})

    assert fail_stalled_runs(repo, stale_seconds=600) == 0
    assert repo.get_run(run.id).status == "running"
