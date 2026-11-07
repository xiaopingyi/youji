from pathlib import Path

from core.db import init_db, make_engine, make_session_factory
from core.task_state import get_or_build_task_state, rebuild_task_state
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository


def make_repo(tmp_path: Path) -> SqlRepository:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'ops-agent.db'}",
        storage="local",
        model="test-model",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def test_branch_session_copies_messages_events_and_task_state(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    source = repo.create_session("原任务")
    run = repo.create_run(source.id, "检查磁盘")
    repo.append_session_event(
        source.id,
        kind="message",
        role="user",
        content="检查磁盘",
        run_id=run.id,
    )
    repo.add_message(source.id, "assistant", "磁盘正常", run_id=run.id)
    repo.finish_run(run.id, status="succeeded", answer="磁盘正常")
    rebuild_task_state(repo, source.id)

    branch = repo.branch_session(source.id)

    assert branch.id != source.id
    assert branch.title.startswith("分支 · ")
    assert len(repo.list_messages(branch.id)) == len(repo.list_messages(source.id))
    assert len(repo.list_session_events(branch.id)) == len(
        repo.list_session_events(source.id)
    )
    state = get_or_build_task_state(repo, branch.id)
    assert state.parent_session_id == source.id
    assert state.forked_from_event_id is not None
    assert state.status == "idle"
    assert state.last_run_id is None
    assert state.goal == "原任务"
    assert len(repo.list_messages(source.id)) == 2


def test_branch_session_does_not_modify_source(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    source = repo.create_session("保持不变")
    repo.append_session_event(
        source.id,
        kind="message",
        role="user",
        content="原始消息",
    )
    before_messages = len(repo.list_messages(source.id))
    before_events = len(repo.list_session_events(source.id))

    repo.branch_session(source.id)

    assert len(repo.list_messages(source.id)) == before_messages
    assert len(repo.list_session_events(source.id)) == before_events
