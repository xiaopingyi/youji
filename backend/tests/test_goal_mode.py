from fakes import FakeRepo

from ops_agent.worker import _maybe_goal_continue


def test_goal_mode_creates_continuation_until_max_rounds() -> None:
    repo = FakeRepo()
    session = repo.create_session("目标模式")
    session.goal_mode = True
    session.goal_max_rounds = 2
    first = repo.create_run(session.id, "完成目标")
    repo.finish_run(first.id, status="succeeded", answer="第一轮")

    second = _maybe_goal_continue(repo, first.id, settings=None)
    assert second is not None
    assert second.status == "queued"
    state = repo.get_task_state(session.id)
    assert state.goal_rounds == 1
    assert state.goal_status == "running"

    repo.finish_run(second.id, status="succeeded", answer="第二轮")
    third = _maybe_goal_continue(repo, second.id, settings=None)
    assert third is not None
    assert repo.get_task_state(session.id).goal_rounds == 2

    repo.finish_run(third.id, status="succeeded", answer="第三轮")
    stopped = _maybe_goal_continue(repo, third.id, settings=None)
    assert stopped is None
    state = repo.get_task_state(session.id)
    assert state.goal_status == "paused"
    assert any(event.kind == "goal_max_rounds" for event in repo.list_events(third.id))


def test_goal_mode_stops_after_completion() -> None:
    repo = FakeRepo()
    session = repo.create_session("目标已完成")
    session.goal_mode = True
    run = repo.create_run(session.id, "完成目标")
    repo.finish_run(run.id, status="succeeded", answer="完成")
    repo.save_task_state(session.id, goal_status="completed")

    assert _maybe_goal_continue(repo, run.id, settings=None) is None
