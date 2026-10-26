from fastapi.testclient import TestClient

from fakes import FakeRepo

from ops_agent.api import create_app


def make_client() -> tuple[TestClient, FakeRepo]:
    repo = FakeRepo()
    return TestClient(create_app(repo=repo)), repo


def test_stop_session_cancels_queue_and_requests_running_cancel() -> None:
    client, repo = make_client()
    session = repo.create_session("停止会话")
    first = repo.create_run(session.id, "第一个任务")
    second = repo.create_run(session.id, "等待中的任务")
    assert repo.claim_next_run().id == first.id

    result = client.post(f"/api/sessions/{session.id}/stop").json()

    assert result["running"] is True
    assert set(result["stopped_run_ids"]) == {first.id, second.id}
    assert repo.get_run(first.id).cancel_requested is True
    assert repo.get_run(second.id).status == "cancelled"


def test_interject_queued_run_injects_into_active_run() -> None:
    client, repo = make_client()
    session = repo.create_session("插话")
    active = repo.create_run(session.id, "原来的任务")
    waiting = repo.create_run(session.id, "补充：先检查 3306 端口")
    assert repo.claim_next_run().id == active.id

    result = client.post(f"/api/runs/{waiting.id}/interject")
    assert result.status_code == 200
    body = result.json()
    assert body["run"]["status"] == "interjected"
    assert body["run"]["question_message_id"] is not None
    assert body["active_run"]["status"] == "running"
    assert repo.get_run(waiting.id).status == "interjected"
    injections = repo.claim_run_injections(active.id)
    assert len(injections) == 1
    assert "3306" in injections[0].content
    assert injections[0].source_run_id == waiting.id
    assert repo.claim_run_injections(active.id) == []

    repeated = client.post(f"/api/runs/{waiting.id}/interject")
    assert repeated.status_code == 200
    assert repeated.json()["run"]["status"] == "interjected"


def test_edit_last_user_message_replaces_turn_and_requeues() -> None:
    client, repo = make_client()
    session = repo.create_session("编辑重发")
    old_run = repo.create_run(session.id, "旧问题：检查磁盘")
    user_message = repo.messages[session.id][0]
    repo.add_message(session.id, "assistant", "旧的停止回答", run_id=old_run.id)
    repo.finish_run(old_run.id, status="cancelled", answer="旧的停止回答")

    response = client.post(
        f"/api/sessions/{session.id}/messages/{user_message.id}/edit",
        json={"content": "新问题：检查内存"},
    )
    assert response.status_code == 200
    new_run = response.json()
    assert new_run["question"] == "新问题：检查内存"
    assert new_run["status"] == "queued"
    assert new_run["question_message_id"] != user_message.id
    assert repo.get_run(old_run.id) is None
    assert [message.content for message in repo.messages[session.id]] == [
        "新问题：检查内存"
    ]
    assert len(repo.list_runs(session.id)) == 1
    assert any(
        event.kind == "message" and event.content == "新问题：检查内存"
        for event in repo.list_session_events(session.id)
    )
    assert not any(
        "旧的停止回答" in event.content
        for event in repo.list_session_events(session.id)
    )


def test_edit_rejects_when_run_active_or_message_is_not_last_user() -> None:
    client, repo = make_client()
    session = repo.create_session("编辑限制")
    first = repo.create_run(session.id, "第一条")
    user_message = repo.messages[session.id][0]
    second = repo.create_run(session.id, "第二条")
    repo.finish_run(first.id, status="cancelled")
    repo.finish_run(second.id, status="cancelled")

    not_last = client.post(
        f"/api/sessions/{session.id}/messages/{user_message.id}/edit",
        json={"content": "改第一条"},
    )
    assert not_last.status_code == 409

    last_user = repo.messages[session.id][-1]
    active = repo.create_run(session.id, "运行中")
    busy = client.post(
        f"/api/sessions/{session.id}/messages/{last_user.id}/edit",
        json={"content": "改最后一条"},
    )
    assert busy.status_code == 409
    assert repo.get_run(active.id).status == "queued"


def test_update_and_delete_queued_message() -> None:
    client, repo = make_client()
    session = repo.create_session("队列编辑删除")
    active = repo.create_run(session.id, "正在执行")
    first = repo.create_run(session.id, "第一条等待")
    second = repo.create_run(session.id, "第二条等待")
    assert repo.claim_next_run().id == active.id

    updated = client.patch(
        f"/api/runs/{first.id}/question",
        json={"content": "第一条等待-已编辑"},
    )
    assert updated.status_code == 200
    assert updated.json()["question"] == "第一条等待-已编辑"
    user_message = next(
        message
        for message in repo.messages[session.id]
        if message.id == first.question_message_id
    )
    assert user_message.content == "第一条等待-已编辑"

    deleted = client.delete(f"/api/runs/{second.id}/queued")
    assert deleted.status_code == 200
    assert repo.get_run(second.id) is None
    assert all(
        message.id != second.question_message_id
        for message in repo.messages[session.id]
    )
    assert repo.get_run(active.id).status == "running"
    assert repo.get_run(first.id).status == "queued"

    not_queued = client.delete(f"/api/runs/{active.id}/queued")
    assert not_queued.status_code == 409
