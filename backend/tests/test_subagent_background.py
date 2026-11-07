from fakes import FakeRepo

from core.subagent import check_background_subagent, dispatch_background_subagent


def _published_agent(repo: FakeRepo):
    agent = repo.create_agent(
        name="后台磁盘检查",
        description=None,
        draft_config={"tools": ["check_disk_usage"]},
    )
    repo.publish_agent(
        agent.id,
        {
            "system_prompt": "你是磁盘检查子智能体。",
            "tools": ["check_disk_usage"],
            "model": "",
            "max_iterations": 3,
        },
    )
    return agent


def test_dispatch_background_subagent_creates_child_run() -> None:
    repo = FakeRepo()
    agent = _published_agent(repo)
    session = repo.create_session("父任务", workspace_id="ws-1")
    parent = repo.create_run(session.id, "并行检查磁盘")

    result = dispatch_background_subagent(
        {"agent_id": agent.id, "task": "检查 xinjiapo 磁盘", "background": True},
        repo=repo,
        run_id=parent.id,
    )

    assert result.ok is True
    child = next(
        run
        for run in repo.runs.values()
        if getattr(run, "parent_run_id", None) == parent.id
    )
    assert child.session_id != parent.session_id
    assert child.question == "检查 xinjiapo 磁盘"
    assert child.status == "queued"
    assert repo.get_session(child.session_id).title.startswith("子任务 · ")
    assert repo.get_session(child.session_id).workspace_id == "ws-1"
    assert any(
        event.kind == "subagent_dispatched"
        for event in repo.list_events(parent.id)
    )


def test_check_background_subagent_only_returns_own_children() -> None:
    repo = FakeRepo()
    agent = _published_agent(repo)
    session = repo.create_session("父任务")
    parent = repo.create_run(session.id, "检查")
    other = repo.create_run(session.id, "别的任务")

    dispatched = dispatch_background_subagent(
        {"agent_id": agent.id, "task": "检查磁盘"},
        repo=repo,
        run_id=parent.id,
    )
    assert dispatched.ok is True
    child = next(
        run
        for run in repo.runs.values()
        if getattr(run, "parent_run_id", None) == parent.id
    )

    denied = check_background_subagent(
        {"run_id": child.id}, repo=repo, run_id=other.id
    )
    assert denied.ok is False

    pending = check_background_subagent(
        {"run_id": child.id}, repo=repo, run_id=parent.id
    )
    assert pending.ok is True
    assert "queued" in pending.content

    repo.finish_run(child.id, status="succeeded", answer="磁盘正常")
    finished = check_background_subagent(
        {"run_id": child.id}, repo=repo, run_id=parent.id
    )
    assert "succeeded" in finished.content
    assert "磁盘正常" in finished.content
