from pathlib import Path

from ops_agent.config import Settings
from ops_agent.repo import SqlRepository
from core.db import init_db, make_engine, make_session_factory
from core.task_context import build_task_context
from core.task_state import (
    apply_run_result,
    get_or_build_task_state,
    rebuild_task_state,
)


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


def test_rebuild_task_state_collects_goal_plan_and_compaction(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    session = repo.create_session("磁盘排查")
    run = repo.create_run(session.id, "检查磁盘")
    user_event = repo.append_session_event(
        session.id,
        kind="message",
        role="user",
        content="检查磁盘",
        run_id=run.id,
    )
    repo.append_event(
        run.id,
        "plan_updated",
        {
            "items": [
                {"title": "检查磁盘", "status": "completed"},
                {"title": "给出建议", "status": "in_progress"},
            ]
        },
    )
    repo.append_session_event(
        session.id,
        kind="compaction",
        role="system",
        content="已经确认磁盘使用率 80%。",
        run_id=None,
        payload={"covers_through_event_id": user_event.id},
    )

    state = rebuild_task_state(repo, session.id)

    assert state.goal == "磁盘排查"
    assert state.summary == "已经确认磁盘使用率 80%。"
    assert state.summary_covers_event_id == user_event.id
    assert state.plan[0]["title"] == "检查磁盘"
    assert state.last_run_id == run.id
    assert state.last_event_id >= user_event.id


def test_get_or_build_rebuilds_stale_state(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    session = repo.create_session("增量")
    first = get_or_build_task_state(repo, session.id)
    assert first.last_event_id == 0

    repo.append_session_event(
        session.id,
        kind="message",
        role="user",
        content="新消息",
    )
    updated = get_or_build_task_state(repo, session.id)
    assert updated.last_event_id > first.last_event_id


def test_apply_run_result_updates_status_and_plan(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    session = repo.create_session("运行归并")
    run = repo.create_run(session.id, "执行检查")
    repo.append_event(
        run.id,
        "plan_updated",
        {"items": [{"title": "执行检查", "status": "completed"}]},
    )
    repo.finish_run(run.id, status="succeeded", answer="完成")

    state = apply_run_result(repo, session.id, run.id)

    assert state.status == "done"
    assert state.last_run_id == run.id
    assert state.plan[0]["status"] == "completed"


def test_build_task_context_prefixes_stable_task_brief(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    session = repo.create_session("上下文")
    state = get_or_build_task_state(repo, session.id)
    state.goal = "排查 nginx"
    state.constraints = ["不要修改生产配置"]
    state.plan = [{"title": "查看日志", "status": "in_progress"}]

    prompt, messages, fit = build_task_context(
        [],
        state,
        system_prompt="BASE",
        question="下一步做什么？",
        tools={},
        max_tokens=2000,
        output_reserve_tokens=200,
    )

    assert "任务简报" in prompt
    assert "排查 nginx" in prompt
    assert "不要修改生产配置" in prompt
    assert "查看日志" in prompt
    assert messages[-1]["role"] == "user"
    assert messages[-1]["content"].endswith("下一步做什么？")
    assert fit.prompt_tokens > 0
