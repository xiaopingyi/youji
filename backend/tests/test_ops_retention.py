"""保留清理：Wiki 版本、证据、告警/任务事件。"""

from __future__ import annotations

import dataclasses
import hashlib
from datetime import datetime, timedelta, timezone

from sqlalchemy import create_engine, select

from core.db import AttachmentRecord, init_db, make_session_factory
from ops_agent.config import Settings
from ops_agent.db.models import (
    AgentJobRecord,
    AlertInstanceRecord,
    FileOperationRecord,
    OpsEvidenceRecord,
    OpsJobRecord,
    WikiPageRecord,
    WikiVersionRecord,
)
from ops_agent.repo import SqlRepository

NOW = datetime(2026, 10, 26, 12, 0, tzinfo=timezone.utc)


def _setup():
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine)), engine


def test_prune_wiki_versions_keeps_newest_and_pinned() -> None:
    repo, engine = _setup()
    workspace = repo.create_workspace(
        name="p", description=None, folders=[], instructions=None
    )
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace.id,
        scope_type="server",
        scope_id="web-1",
        category="identity",
        title="identity",
        content_md="v1",
        content_json={},
    )
    old = NOW - timedelta(days=10)
    with make_session_factory(engine)() as session:
        current = session.get(WikiPageRecord, page.id)
        for version in range(2, 26):
            content = f"v{version}"
            session.add(
                WikiVersionRecord(
                    id=f"wv-{version}",
                    page_id=page.id,
                    version=version,
                    content_md=content,
                    content_hash=hashlib.sha256(content.encode()).hexdigest(),
                    change_kind="refresh",
                    pinned=False,
                    created_at=old,
                )
            )
        current.current_version = 25
        current.content_md = "v25"
        first = session.scalar(
            select(WikiVersionRecord).where(
                WikiVersionRecord.page_id == page.id,
                WikiVersionRecord.version == 1,
            )
        )
        if first is not None:
            first.created_at = old
        session.commit()
    repo.set_wiki_version_pinned(page.id, 2, True)
    deleted = repo.prune_wiki_versions(max_versions=20, max_days=1, now=NOW)
    assert deleted == 4
    with make_session_factory(engine)() as session:
        names = {
            item.version: item.pinned
            for item in session.scalars(
                select(WikiVersionRecord).where(
                    WikiVersionRecord.page_id == page.id
                )
            )
        }
    assert len(names) == 21
    assert names[2] is True
    assert 25 in names and 6 in names
    assert 1 not in names and 3 not in names


def test_prune_evidence_expired_and_capacity() -> None:
    repo, engine = _setup()
    with make_session_factory(engine)() as session:
        session.add_all(
            [
                OpsEvidenceRecord(
                    id="e-old",
                    workspace_id="ws",
                    resource_id="web-1",
                    collector_id="identity",
                    content_redacted="old",
                    size_bytes=10,
                    observed_at=NOW - timedelta(days=40),
                    expires_at=NOW - timedelta(days=10),
                ),
                OpsEvidenceRecord(
                    id="e-expired",
                    workspace_id="ws",
                    resource_id="web-1",
                    collector_id="identity",
                    content_redacted="expired",
                    size_bytes=10,
                    observed_at=NOW - timedelta(days=2),
                    expires_at=NOW - timedelta(days=1),
                ),
                OpsEvidenceRecord(
                    id="e-fresh",
                    workspace_id="ws",
                    resource_id="web-1",
                    collector_id="identity",
                    content_redacted="fresh",
                    size_bytes=10,
                    observed_at=NOW - timedelta(hours=1),
                    expires_at=NOW + timedelta(days=10),
                ),
            ]
        )
        session.commit()
    stats = repo.prune_evidence(
        retention_days=30, max_bytes=1024, now=NOW
    )
    assert stats["expired"] == 2
    with make_session_factory(engine)() as session:
        remaining = list(session.scalars(select(OpsEvidenceRecord)))
    assert [item.id for item in remaining] == ["e-fresh"]

    with make_session_factory(engine)() as session:
        session.get(OpsEvidenceRecord, "e-fresh").size_bytes = 100
        session.add_all(
            [
                OpsEvidenceRecord(
                    id="e-older",
                    workspace_id="ws",
                    resource_id="web-1",
                    collector_id="identity",
                    content_redacted="older",
                    size_bytes=60,
                    observed_at=NOW - timedelta(hours=3),
                    expires_at=NOW + timedelta(days=10),
                ),
                OpsEvidenceRecord(
                    id="e-newer",
                    workspace_id="ws",
                    resource_id="web-1",
                    collector_id="identity",
                    content_redacted="newer",
                    size_bytes=60,
                    observed_at=NOW - timedelta(hours=2),
                    expires_at=NOW + timedelta(days=10),
                ),
            ]
        )
        session.commit()
    capacity = repo.prune_evidence(
        retention_days=30, max_bytes=120, now=NOW
    )
    assert capacity["capacity"] >= 1


def test_prune_ops_events_protects_active_rows() -> None:
    repo, engine = _setup()
    old = NOW - timedelta(days=120)
    resolved = repo.create_alert_instance(
        workspace_id="ws",
        server_id="web-1",
        rule_id="rule",
        fingerprint="old",
        metric="cpu.percent",
        dimensions={},
        severity="warning",
        condition_state="recovered",
        workflow_state="resolved",
        value=1.0,
        threshold=90.0,
        last_fired_at=old,
    )
    active = repo.create_alert_instance(
        workspace_id="ws",
        server_id="web-1",
        rule_id="rule",
        fingerprint="active",
        metric="cpu.percent",
        dimensions={},
        severity="warning",
        condition_state="firing",
        workflow_state="open",
        value=95.0,
        threshold=90.0,
        last_fired_at=old,
    )
    old_job = repo.create_ops_job(job_type="scan", workspace_id="ws", payload={})
    repo.update_ops_job(old_job.id, status="succeeded", finished=True)
    active_job = repo.create_ops_job(job_type="scan", workspace_id="ws", payload={})
    old_op = repo.create_file_operation(
        workspace_id="ws", server_id="web-1", path="/tmp/x", operation="write"
    )
    repo.finish_file_operation(old_op.id, status="succeeded")
    with make_session_factory(engine)() as session:
        session.get(AlertInstanceRecord, resolved.id).last_fired_at = old
        session.get(OpsJobRecord, old_job.id).finished_at = old
        session.get(FileOperationRecord, old_op.id).finished_at = old
        session.commit()
    stats = repo.prune_ops_events(retention_days=90, now=NOW)
    assert stats == {"alerts": 1, "jobs": 1, "file_operations": 1}
    with make_session_factory(engine)() as session:
        assert session.get(AlertInstanceRecord, active.id) is not None
        assert session.get(AlertInstanceRecord, resolved.id) is None
        assert session.get(OpsJobRecord, active_job.id) is not None
        assert session.get(OpsJobRecord, old_job.id) is None
        assert session.get(FileOperationRecord, old_op.id) is None


def test_prune_run_events_only_touches_old_finished_runs() -> None:
    from core.db import RunRecord

    repo, engine = _setup()
    session = repo.create_session(title="保留")
    old_run = repo.create_run(session.id, "旧运行")
    new_run = repo.create_run(session.id, "新运行")
    active_run = repo.create_run(session.id, "进行中")
    for run in (old_run, new_run, active_run):
        repo.append_event(run.id, "tool_call", {"id": f"c-{run.id[:6]}", "name": "probe"})
    repo.update_run_status(old_run.id, "succeeded")
    repo.update_run_status(new_run.id, "failed")

    with make_session_factory(engine)() as raw:
        raw.get(RunRecord, old_run.id).finished_at = NOW - timedelta(days=400)
        raw.get(RunRecord, new_run.id).finished_at = NOW - timedelta(days=10)
        raw.commit()

    before = len(repo.list_events(old_run.id))
    result = repo.prune_run_events(retention_days=180, now=NOW)

    assert result == {"runs": 1, "events": before}
    assert repo.list_events(old_run.id) == []
    assert repo.list_events(new_run.id)
    assert repo.list_events(active_run.id)
    # 消息（用户提问与最终回答）不随事件清理
    assert len(repo.list_messages(session.id)) >= 3


def test_maintain_retention_can_disable_run_event_pruning() -> None:
    from ops_agent.config import Settings
    from ops_agent.ops.retention import maintain_retention

    repo, _engine = _setup()
    settings = Settings(
        base_url="https://llm.example/v1",
        api_key="test",
        model="test-model",
        run_event_retention_days=0,
    )
    stats = maintain_retention(repo, settings, now=NOW)
    assert stats["run_events"] == {"runs": 0, "events": 0}


def test_maintain_retention_prunes_old_run_events() -> None:
    from core.db import RunRecord
    from ops_agent.config import Settings
    from ops_agent.ops.retention import maintain_retention

    repo, engine = _setup()
    session = repo.create_session(title="保留")
    run = repo.create_run(session.id, "旧运行")
    repo.append_event(run.id, "tool_call", {"id": "c1", "name": "probe"})
    repo.update_run_status(run.id, "succeeded")
    with make_session_factory(engine)() as raw:
        raw.get(RunRecord, run.id).finished_at = NOW - timedelta(days=400)
        raw.commit()

    settings = Settings(
        base_url="https://llm.example/v1",
        api_key="test",
        model="test-model",
        run_event_retention_days=180,
    )
    stats = maintain_retention(repo, settings, now=NOW)

    assert stats["run_events"]["runs"] == 1
    assert repo.list_events(run.id) == []


def test_prune_agent_jobs_keeps_active_and_recent() -> None:
    repo, engine = _setup()
    endpoint = repo.create_agent_endpoint(
        workspace_id="ws-agent",
        name="边缘节点",
        server_alias="web-1",
    )

    def make(status: str, days: int, *, finished: bool = True) -> str:
        job = repo.create_agent_job(
            endpoint_id=endpoint.id,
            workspace_id=endpoint.workspace_id,
            server_alias=endpoint.server_alias,
            kind="command",
            command="echo hi",
            timeout_seconds=5,
            max_output_chars=100,
            status=status,
        )
        with make_session_factory(engine)() as session:
            record = session.get(AgentJobRecord, job.id)
            record.created_at = NOW - timedelta(days=days)
            record.finished_at = (
                NOW - timedelta(days=days) if finished else None
            )
            session.commit()
        return job.id

    old = make("succeeded", 40)
    recent = make("failed", 5)
    active = make("claimed", 40, finished=False)

    assert repo.prune_agent_jobs(retention_days=30, now=NOW) == 1
    remaining = {item.id for item in repo.list_agent_jobs(limit=100)}
    assert remaining == {recent, active}
    assert old not in remaining


def test_maintain_retention_prunes_attachments(tmp_path) -> None:
    from ops_agent.ops.retention import maintain_retention

    repo, engine = _setup()
    session = repo.create_session("附件会话")
    old_file = tmp_path / "old.bin"
    new_file = tmp_path / "new.bin"
    old_file.write_bytes(b"old")
    new_file.write_bytes(b"new")
    old = repo.create_attachment(
        session_id=session.id,
        filename="old.bin",
        content_type="application/octet-stream",
        size=3,
        storage_path=str(old_file),
        text_content=None,
    )
    fresh = repo.create_attachment(
        session_id=session.id,
        filename="new.bin",
        content_type="application/octet-stream",
        size=3,
        storage_path=str(new_file),
        text_content=None,
    )
    with make_session_factory(engine)() as db:
        old_record = db.get(AttachmentRecord, old.id)
        old_record.created_at = NOW - timedelta(days=120)
        new_record = db.get(AttachmentRecord, fresh.id)
        new_record.created_at = NOW - timedelta(days=1)
        db.commit()

    settings = dataclasses.replace(
        Settings.from_env({}), attachment_retention_days=90
    )
    stats = maintain_retention(repo, settings, now=NOW)

    assert stats["attachments"] == {"records": 1, "files": 1, "failed": 0}
    assert not old_file.exists()
    assert new_file.exists()
    assert repo.get_attachment(old.id) is None
    assert repo.get_attachment(fresh.id) is not None


def test_attachment_retention_zero_disables_cleanup(tmp_path) -> None:
    from ops_agent.ops.retention import maintain_retention

    repo, engine = _setup()
    session = repo.create_session("附件会话")
    attachment = repo.create_attachment(
        session_id=session.id,
        filename="keep.bin",
        content_type=None,
        size=1,
        storage_path=str(tmp_path / "keep.bin"),
        text_content=None,
    )
    with make_session_factory(engine)() as db:
        db.get(AttachmentRecord, attachment.id).created_at = NOW - timedelta(days=400)
        db.commit()

    settings = dataclasses.replace(
        Settings.from_env({}), attachment_retention_days=0
    )
    stats = maintain_retention(repo, settings, now=NOW)

    assert stats["attachments"]["records"] == 0
    assert repo.get_attachment(attachment.id) is not None
