from fakes import FakeRepo

from core.task_state import apply_run_result, rebuild_task_state


def _seed(repo: FakeRepo):
    session = repo.create_session("reducer 测试")
    run = repo.create_run(session.id, "不要修改生产配置，先备份再重启 nginx")
    repo.append_event(
        run.id,
        "tool_call",
        {
            "id": "call-file",
            "name": "workspace_write",
            "arguments": '{"path": "/tmp/ops-agent-test.txt"}',
        },
    )
    repo.append_event(
        run.id,
        "tool_result",
        {
            "id": "call-file",
            "name": "workspace_write",
            "ok": True,
            "content": "written",
        },
    )
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-restart",
        tool_name="restart_service",
        arguments={"host": "xinjiapo", "service": "nginx"},
        summary="重启 nginx",
        lease_scope={
            "tool": "restart_service",
            "host": "xinjiapo",
            "resource": "nginx",
            "label": "xinjiapo · 重启 nginx",
        },
    )
    repo.append_event(
        run.id,
        "approval_decided",
        {
            "approval_id": approval.id,
            "decision": "approved",
            "decided_by": "tester",
        },
    )
    repo.append_event(
        run.id,
        "lease_created",
        {"label": "xinjiapo · 重启 nginx", "minutes": 30},
    )
    repo.finish_run(run.id, status="succeeded", answer="已处理")
    return session, run


def test_reducer_extracts_constraints_decisions_and_artifacts() -> None:
    repo = FakeRepo()
    session, run = _seed(repo)

    state = apply_run_result(repo, session.id, run.id)

    assert any("不要修改生产配置" in item for item in state.constraints)
    assert any(
        item.get("text", "").startswith("审批通过：restart_service")
        for item in state.decisions
        if isinstance(item, dict)
    )
    assert any(
        "授权租约" in item.get("text", "")
        for item in state.decisions
        if isinstance(item, dict)
    )
    assert any(
        item.get("type") == "file"
        and item.get("label") == "/tmp/ops-agent-test.txt"
        for item in state.artifacts
        if isinstance(item, dict)
    )


def test_reducer_is_idempotent_and_rebuild_matches() -> None:
    repo = FakeRepo()
    session, run = _seed(repo)

    first = apply_run_result(repo, session.id, run.id)
    second = apply_run_result(repo, session.id, run.id)
    rebuilt = rebuild_task_state(repo, session.id)

    assert len(second.decisions) == len(first.decisions)
    assert len(second.artifacts) == len(first.artifacts)
    assert len(rebuilt.decisions) == len(first.decisions)
    assert len(rebuilt.artifacts) == len(first.artifacts)
    assert {item["id"] for item in rebuilt.decisions} == {
        item["id"] for item in first.decisions
    }
    assert {item["id"] for item in rebuilt.artifacts} == {
        item["id"] for item in first.artifacts
    }


def test_reducer_handles_change_and_wiki_artifacts() -> None:
    repo = FakeRepo()
    session = repo.create_session("产物类型")
    run = repo.create_run(session.id, "创建一个批量变更计划")
    repo.append_event(
        run.id,
        "tool_call",
        {
            "id": "call-change",
            "name": "propose_batch_change",
            "arguments": (
                '{"title": "升级 nginx", "servers": ["xinjiapo", "hw-253"]}'
            ),
        },
    )
    repo.append_event(
        run.id,
        "tool_result",
        {
            "id": "call-change",
            "name": "propose_batch_change",
            "ok": True,
            "content": "created",
        },
    )
    repo.finish_run(run.id, status="succeeded", answer="已创建")

    state = apply_run_result(repo, session.id, run.id)

    assert any(
        item.get("type") == "change" and item.get("label") == "升级 nginx"
        for item in state.artifacts
        if isinstance(item, dict)
    )
    assert any(
        "已创建批量变更计划：升级 nginx" in item.get("text", "")
        for item in state.decisions
        if isinstance(item, dict)
    )


def test_reducer_skips_rhetorical_constraints_and_aggregates_shell_approvals() -> None:
    repo = FakeRepo()
    session = repo.create_session("噪声控制")
    run = repo.create_run(session.id, "能不能直接配置模型，反正这个也用不了多少token")
    for index in range(2):
        approval = repo.ensure_approval(
            run_id=run.id,
            call_id=f"shell-{index}",
            tool_name="run_shell",
            arguments={"command": "sudo -n docker ps"},
            summary="Shell 命令需要确认：sudo -n docker ps",
        )
        repo.append_event(
            run.id,
            "approval_decided",
            {
                "approval_id": approval.id,
                "decision": "approved",
                "decided_by": "tester",
            },
        )
    repo.finish_run(run.id, status="succeeded", answer="完成")

    state = apply_run_result(repo, session.id, run.id)

    assert not state.constraints
    assert any(
        item.get("text") == "本轮批准了 2 个 Shell 命令"
        for item in state.decisions
        if isinstance(item, dict)
    )
    assert not any(
        "docker ps" in item.get("text", "")
        for item in state.decisions
        if isinstance(item, dict)
    )


def test_rebuild_drops_stale_false_constraint() -> None:
    repo = FakeRepo()
    session = repo.create_session("重建清理")
    repo.save_task_state(
        session.id,
        constraints=["能不能直接配置模型，反正这个也用不了多少token"],
    )

    rebuilt = rebuild_task_state(repo, session.id)

    assert not rebuilt.constraints
