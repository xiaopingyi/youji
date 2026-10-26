from fakes import FakeRepo

from ops_agent.config import Settings
from ops_agent.worker import _maybe_auto_continue


def _finish_with_budget_stop(repo: FakeRepo, run, *, answer: str = "stopped") -> None:
    repo.append_event(
        run.id,
        "budget_exceeded",
        {"reasons": ["达到最大工具轮数（12）"]},
    )
    repo.add_message(run.session_id, "assistant", answer, run_id=run.id)
    repo.finish_run(run.id, status="succeeded", answer=answer)


def test_budget_stop_compacts_and_auto_continues_once() -> None:
    repo = FakeRepo()
    session = repo.create_session("自动续跑")
    run = repo.create_run(session.id, "检查 compose 项目")
    _finish_with_budget_stop(repo, run)
    messages_before = len(repo.list_messages(session.id))

    continuation = _maybe_auto_continue(
        repo,
        run.id,
        settings=Settings(),
        client=None,
    )

    assert continuation is not None
    assert continuation.auto_continue is True
    assert continuation.question_message_id is None
    assert "继续完成上一个任务" in continuation.question
    assert len(repo.list_messages(session.id)) == messages_before
    assert len(repo.list_runs(session.id)) == 2
    events = repo.list_session_events(session.id)
    compaction = [event for event in events if event.kind == "compaction"]
    assert len(compaction) == 1
    assert compaction[0].payload["manual"] is False
    assert any(
        event.kind == "auto_continue" for event in repo.list_events(run.id)
    )

    _finish_with_budget_stop(repo, continuation, answer="stopped again")
    second = _maybe_auto_continue(
        repo,
        continuation.id,
        settings=Settings(),
        client=None,
    )
    assert second is None
    assert len(repo.list_runs(session.id)) == 2


def test_auto_continue_skips_when_another_run_is_active() -> None:
    repo = FakeRepo()
    session = repo.create_session("自动续跑互斥")
    run = repo.create_run(session.id, "检查磁盘")
    _finish_with_budget_stop(repo, run)
    queued = repo.create_run(session.id, "用户又发了一条")

    continuation = _maybe_auto_continue(
        repo,
        run.id,
        settings=Settings(),
        client=None,
    )

    assert continuation is None
    assert queued.status == "queued"
    assert len(repo.list_runs(session.id)) == 2
    assert not any(
        event.kind == "compaction" for event in repo.list_session_events(session.id)
    )


def test_no_auto_continue_without_budget_event() -> None:
    repo = FakeRepo()
    session = repo.create_session("普通完成")
    run = repo.create_run(session.id, "只回复 ok")
    repo.add_message(session.id, "assistant", "ok", run_id=run.id)
    repo.finish_run(run.id, status="succeeded", answer="ok")

    assert (
        _maybe_auto_continue(repo, run.id, settings=Settings(), client=None)
        is None
    )
    assert len(repo.list_runs(session.id)) == 1
