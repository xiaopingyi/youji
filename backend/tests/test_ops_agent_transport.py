"""常驻被控端传输层：端点、令牌、任务队列、网关与客户端安全边界。"""

from __future__ import annotations

import os
import re
import stat
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.agent_client import (
    AgentClient,
    AgentClientError,
    _read_state,
    _write_state,
    command_denied,
    run_command,
)
from ops_agent.api import create_app
from ops_agent.ops import agent_transport
from ops_agent.ops.agent_transport import (
    AgentAuthError,
    AgentJobError,
    AgentTransportError,
    claim_job,
    configure_agent_gateway,
    create_endpoint,
    delete_endpoint,
    enqueue_job,
    enroll,
    get_endpoint,
    heartbeat,
    list_endpoints,
    list_jobs,
    rotate_endpoint,
    submit_result,
    try_run_remote,
    update_endpoint,
)
from ops_agent.repo import SqlRepository


@pytest.fixture(autouse=True)
def _reset_gateway():
    yield
    configure_agent_gateway(None)


def _setup(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'agent.db'}")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    workspace = repo.create_workspace(
        name="演示项目", description=None, folders=[], instructions=None, enabled=True
    )
    other = repo.create_workspace(
        name="其他项目", description=None, folders=[], instructions=None, enabled=True
    )
    for alias in ("web-1", "web-2"):
        repo.create_server_target(
            alias=alias,
            name=alias,
            address="127.0.0.1",
            ssh_user="root",
            auth_method="agent",
            enabled=True,
            restartable_services=[],
        )
        repo.add_project_resource(workspace.id, alias)
    return repo, workspace, other


def _enrolled(repo, workspace, alias: str = "web-1"):
    record, enrollment_token = create_endpoint(
        repo, workspace_id=workspace.id, name="边缘节点", server_alias=alias
    )
    updated, session_token = enroll(
        repo,
        token=enrollment_token,
        hostname="edge-01",
        agent_version="0.1.0",
        capabilities={"platform": "linux"},
    )
    return updated, session_token


def test_endpoint_scope_uniqueness_and_rotation(tmp_path) -> None:
    repo, workspace, other = _setup(tmp_path)
    record, token = create_endpoint(
        repo, workspace_id=workspace.id, name="边缘节点", server_alias="web-1"
    )
    assert record.status == "pending"
    assert record.enrollment_prefix == token[:8]
    assert record.enrollment_hash is not None
    assert record.token_hash is None

    # 同一项目同一别名不能重复注册。
    with pytest.raises(AgentTransportError):
        create_endpoint(
            repo, workspace_id=workspace.id, name="重复", server_alias="web-1"
        )
    # 服务器必须在项目范围内。
    with pytest.raises(AgentTransportError):
        create_endpoint(
            repo, workspace_id=workspace.id, name="越权", server_alias="web-9"
        )
    with pytest.raises(AgentTransportError):
        create_endpoint(
            repo, workspace_id=other.id, name="越权", server_alias="web-1"
        )
    with pytest.raises(AgentTransportError):
        create_endpoint(
            repo, workspace_id=workspace.id, name="  ", server_alias="web-1"
        )

    rotated, new_token = rotate_endpoint(repo, record.id)
    assert rotated.status == "pending"
    assert new_token != token
    with pytest.raises(AgentAuthError):
        enroll(repo, token=token)
    enrolled, session_token = enroll(repo, token=new_token)
    assert enrolled.status == "active"
    assert enrolled.enrollment_hash is None
    assert enrolled.enrollment_prefix is None

    # 停用后不能认证；重新启用回到可用状态。
    disabled = update_endpoint(repo, record.id, enabled=False)
    assert disabled.status == "disabled"
    with pytest.raises(AgentAuthError) as denied_session:
        claim_job(repo, token=session_token)
    assert denied_session.value.status_code == 403

    # 停用端点的新注册令牌同样被拒绝。
    disabled_endpoint, disabled_token = create_endpoint(
        repo, workspace_id=workspace.id, name="停用端点", server_alias="web-2"
    )
    update_endpoint(repo, disabled_endpoint.id, enabled=False)
    with pytest.raises(AgentAuthError) as denied_enroll:
        enroll(repo, token=disabled_token)
    assert denied_enroll.value.status_code == 403

    enabled = update_endpoint(repo, record.id, enabled=True)
    assert enabled.status == "active"  # 会话令牌仍在有效期内
    assert claim_job(repo, token=session_token) is None

    assert delete_endpoint(repo, record.id) is True
    assert delete_endpoint(repo, record.id) is False
    assert [item.id for item in list_endpoints(repo, workspace_id=workspace.id)] == [
        disabled_endpoint.id
    ]


def test_enrollment_single_use_expiry_and_heartbeat(tmp_path) -> None:
    repo, workspace, _other = _setup(tmp_path)
    record, enrollment_token = create_endpoint(
        repo, workspace_id=workspace.id, name="边缘节点", server_alias="web-1"
    )
    active, session_token = enroll(
        repo,
        token=enrollment_token,
        hostname="edge-01",
        agent_version="0.1.0",
        capabilities={"platform": "linux"},
    )
    assert active.status == "active"
    assert active.enrolled_at is not None
    assert active.last_seen_at is not None
    assert active.capabilities == {"platform": "linux"}

    # 注册令牌只能使用一次。
    with pytest.raises(AgentAuthError):
        enroll(repo, token=enrollment_token)

    time.sleep(0.01)
    beat = heartbeat(
        repo,
        token=session_token,
        hostname="edge-02",
        agent_version="0.2.0",
        capabilities={"platform": "linux", "arch": "arm64"},
    )
    assert beat.hostname == "edge-02"
    assert beat.agent_version == "0.2.0"
    assert beat.capabilities["arch"] == "arm64"
    assert beat.last_seen_at >= active.last_seen_at

    repo.update_agent_endpoint(
        record.id, token_expires_at=datetime.now(timezone.utc) - timedelta(seconds=1)
    )
    with pytest.raises(AgentAuthError) as expired:
        claim_job(repo, token=session_token)
    assert expired.value.status_code == 403

    with pytest.raises(AgentAuthError):
        claim_job(repo, token="not-a-token")
    with pytest.raises(AgentAuthError):
        claim_job(repo, token=None)

    # 注册令牌过期后不能再换取会话令牌。
    expired_endpoint, expired_token = create_endpoint(
        repo, workspace_id=workspace.id, name="过期端点", server_alias="web-2"
    )
    repo.update_agent_endpoint(
        expired_endpoint.id,
        enrollment_expires_at=datetime.now(timezone.utc) - timedelta(seconds=1),
    )
    with pytest.raises(AgentAuthError) as enrollment_expired:
        enroll(repo, token=expired_token)
    assert enrollment_expired.value.status_code == 403


def test_claim_result_truncation_and_idempotency(tmp_path) -> None:
    repo, workspace, _other = _setup(tmp_path)
    active, session_token = _enrolled(repo, workspace)
    job = enqueue_job(
        repo,
        endpoint_id=active.id,
        command="cat /var/log/app.log",
        timeout_seconds=30,
        max_output_chars=40,
    )
    assert job.status == "queued"
    claimed = claim_job(repo, token=session_token)
    assert claimed is not None
    assert claimed.id == job.id
    assert claimed.status == "claimed"
    assert claim_job(repo, token=session_token) is None

    result = submit_result(
        repo,
        token=session_token,
        job_id=job.id,
        status="succeeded",
        exit_code=0,
        stdout="x" * 200,
        stderr="",
    )
    assert result.status == "succeeded"
    assert result.truncated is True
    assert result.stdout is not None and len(result.stdout) == 40
    assert result.stdout.endswith(agent_transport.TRUNCATION_MARKER)
    assert result.finished_at is not None

    # 重复上报是幂等的，不覆盖已有结果。
    again = submit_result(
        repo,
        token=session_token,
        job_id=job.id,
        status="failed",
        exit_code=9,
        stdout="overwrite",
    )
    assert again.status == "succeeded"
    assert again.stdout == result.stdout

    # 其他端点不能上报该任务。
    other_endpoint, other_token = _enrolled(repo, workspace, alias="web-2")
    with pytest.raises(AgentJobError):
        submit_result(
            repo,
            token=other_token,
            job_id=job.id,
            status="succeeded",
            exit_code=0,
        )
    assert other_endpoint.id != active.id

    assert [item.id for item in list_jobs(repo, endpoint_id=active.id)] == [job.id]


def test_result_status_normalization_and_queue_guards(tmp_path) -> None:
    repo, workspace, _other = _setup(tmp_path)
    active, session_token = _enrolled(repo, workspace)

    queued = enqueue_job(
        repo, endpoint_id=active.id, command="echo hi", max_output_chars=100
    )
    with pytest.raises(AgentJobError):
        submit_result(
            repo,
            token=session_token,
            job_id=queued.id,
            status="succeeded",
            exit_code=0,
        )
    with pytest.raises(AgentJobError):
        submit_result(
            repo,
            token=session_token,
            job_id="missing",
            status="succeeded",
            exit_code=0,
        )

    claimed = claim_job(repo, token=session_token)
    assert claimed is not None
    with pytest.raises(AgentJobError):
        submit_result(
            repo,
            token=session_token,
            job_id=claimed.id,
            status="done",
            exit_code=0,
        )
    failed = submit_result(
        repo,
        token=session_token,
        job_id=claimed.id,
        status="succeeded",
        exit_code=2,
        stderr="boom",
    )
    assert failed.status == "failed"
    assert failed.exit_code == 2

    timeout_job = enqueue_job(repo, endpoint_id=active.id, command="sleep 9")
    claim_job(repo, token=session_token)
    timed = submit_result(
        repo,
        token=session_token,
        job_id=timeout_job.id,
        status="timeout",
    )
    assert timed.status == "timeout"
    assert timed.error == "被控端执行超时"

    # 过期任务被标记 timeout，且不能被再次领取。
    stale = repo.create_agent_job(
        endpoint_id=active.id,
        workspace_id=workspace.id,
        server_alias=active.server_alias,
        command="echo stale",
        timeout_seconds=1,
        max_output_chars=100,
        status="queued",
        expires_at=datetime.now(timezone.utc) - timedelta(seconds=5),
    )
    assert claim_job(repo, token=session_token) is None
    assert repo.get_agent_job(stale.id).status == "timeout"


def test_gateway_runs_through_agent_and_falls_back(tmp_path) -> None:
    repo, workspace, _other = _setup(tmp_path)
    active, session_token = _enrolled(repo, workspace)
    configure_agent_gateway(repo)

    result: dict[str, str] = {}

    def call_gateway() -> None:
        try:
            result["output"] = try_run_remote(
                "web-1", "hostname", timeout=10, max_output_chars=100
            ) or ""
        except Exception as exc:  # noqa: BLE001 - 测试线程收集异常
            result["error"] = str(exc)

    thread = threading.Thread(target=call_gateway)
    thread.start()

    job = None
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        jobs = list_jobs(repo, endpoint_id=active.id, status="queued")
        if jobs:
            job = claim_job(repo, token=session_token)
            if job is not None:
                break
        time.sleep(0.02)
    assert job is not None
    submit_result(
        repo,
        token=session_token,
        job_id=job.id,
        status="succeeded",
        exit_code=0,
        stdout="edge-01\n",
        stderr="warn\n",
    )
    thread.join(timeout=5)
    assert "error" not in result
    assert result["output"] == "edge-01\nwarn"

    # 没有端点的别名回退 SSH（返回 None）。
    assert try_run_remote("web-2", "hostname") is None

    # 会话过期时快速失败，不再等待任务超时。
    repo.update_agent_endpoint(
        active.id, token_expires_at=datetime.now(timezone.utc) - timedelta(seconds=1)
    )
    with pytest.raises(AgentTransportError):
        try_run_remote("web-1", "hostname")

    # 停用端点后不再静默回退，而是显式报错。
    update_endpoint(repo, active.id, enabled=False)
    with pytest.raises(AgentTransportError):
        try_run_remote("web-1", "hostname")
    # 待注册端点仍允许 SSH 回退。
    pending, _token = create_endpoint(
        repo, workspace_id=workspace.id, name="待注册", server_alias="web-2"
    )
    assert pending.status == "pending"
    assert try_run_remote("web-2", "hostname") is None


def test_gateway_timeout_marks_job(tmp_path, monkeypatch) -> None:
    repo, workspace, _other = _setup(tmp_path)
    active, _session = _enrolled(repo, workspace)
    configure_agent_gateway(repo)

    clock = iter([0.0, 0.0, 100.0, 100.0])
    monkeypatch.setattr(agent_transport.time, "monotonic", lambda: next(clock, 100.0))
    monkeypatch.setattr(agent_transport.time, "sleep", lambda _seconds: None)

    with pytest.raises(AgentTransportError):
        try_run_remote("web-1", "sleep 60", timeout=1)
    jobs = list_jobs(repo, endpoint_id=active.id)
    assert len(jobs) == 1
    assert jobs[0].status == "timeout"
    assert "超时" in (jobs[0].error or "")


def test_agent_api_flow_and_auth(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "agent.key"))
    repo, workspace, other = _setup(tmp_path)
    client = TestClient(create_app(repo=repo))

    created = client.post(
        "/api/ops/agent-endpoints",
        json={
            "workspace_id": workspace.id,
            "name": "边缘节点",
            "server_alias": "web-1",
            "enrollment_ttl_hours": 24,
        },
    )
    assert created.status_code == 201, created.text
    payload = created.json()
    endpoint_id = payload["id"]
    enrollment_token = payload["enrollment_token"]
    assert payload["status"] == "pending"
    assert "token_hash" not in payload
    assert "enrollment_hash" not in payload

    listed = client.get(
        "/api/ops/agent-endpoints", params={"workspace_id": workspace.id}
    ).json()
    assert [item["id"] for item in listed] == [endpoint_id]
    assert (
        client.get(
            "/api/ops/agent-endpoints", params={"workspace_id": other.id}
        ).json()
        == []
    )
    assert client.get("/api/ops/agent-endpoints/missing").status_code == 404

    duplicate = client.post(
        "/api/ops/agent-endpoints",
        json={
            "workspace_id": workspace.id,
            "name": "重复",
            "server_alias": "web-1",
        },
    )
    assert duplicate.status_code == 400

    enroll_response = client.post(
        "/api/agent/enroll",
        json={
            "token": enrollment_token,
            "hostname": "edge-01",
            "agent_version": "0.1.0",
            "capabilities": {"platform": "linux"},
        },
    )
    assert enroll_response.status_code == 200, enroll_response.text
    session_token = enroll_response.json()["session_token"]
    assert enroll_response.json()["endpoint"]["status"] == "active"
    # 一次性注册令牌不能重复使用。
    assert (
        client.post("/api/agent/enroll", json={"token": enrollment_token}).status_code
        == 401
    )

    assert client.post("/api/agent/heartbeat", json={}).status_code == 401
    beat = client.post(
        "/api/agent/heartbeat",
        json={"hostname": "edge-02"},
        headers={"Authorization": f"Bearer {session_token}"},
    )
    assert beat.status_code == 200
    assert beat.json()["endpoint"]["hostname"] == "edge-02"

    no_job = client.post(
        "/api/agent/jobs/claim",
        json={"wait_seconds": 0},
        headers={"Authorization": f"Bearer {session_token}"},
    )
    assert no_job.status_code == 200
    assert no_job.json()["job"] is None

    record = get_endpoint(repo, endpoint_id)
    job = enqueue_job(
        repo,
        endpoint_id=record.id,
        command="echo hello",
        timeout_seconds=10,
        max_output_chars=10,
    )
    claimed = client.post(
        "/api/agent/jobs/claim",
        json={"wait_seconds": 0},
        headers={"Authorization": f"Bearer {session_token}"},
    )
    assert claimed.status_code == 200
    assert claimed.json()["job"]["id"] == job.id
    assert claimed.json()["job"]["command"] == "echo hello"

    reported = client.post(
        f"/api/agent/jobs/{job.id}/result",
        json={
            "status": "succeeded",
            "exit_code": 0,
            "stdout": "hello from agent",
            "stderr": "",
        },
        headers={"Authorization": f"Bearer {session_token}"},
    )
    assert reported.status_code == 200
    assert reported.json()["job"]["status"] == "succeeded"
    assert reported.json()["job"]["truncated"] is True
    assert len(reported.json()["job"]["stdout"]) == 10

    jobs = client.get(f"/api/ops/agent-endpoints/{endpoint_id}/jobs").json()
    assert [item["id"] for item in jobs] == [job.id]

    # 错误令牌 401；停用端点 403。
    assert (
        client.post(
            "/api/agent/heartbeat",
            json={},
            headers={"Authorization": "Bearer nope"},
        ).status_code
        == 401
    )
    disabled = client.patch(
        f"/api/ops/agent-endpoints/{endpoint_id}", json={"enabled": False}
    )
    assert disabled.status_code == 200
    assert disabled.json()["status"] == "disabled"
    assert (
        client.post(
            "/api/agent/heartbeat",
            json={},
            headers={"Authorization": f"Bearer {session_token}"},
        ).status_code
        == 403
    )

    rotated = client.post(
        f"/api/ops/agent-endpoints/{endpoint_id}/rotate", json={}
    )
    assert rotated.status_code == 200
    assert rotated.json()["status"] == "pending"
    assert rotated.json()["enrollment_token"] != enrollment_token

    deleted = client.delete(f"/api/ops/agent-endpoints/{endpoint_id}")
    assert deleted.status_code == 200
    assert client.get(f"/api/ops/agent-endpoints/{endpoint_id}").status_code == 404


def test_client_command_policy_execution_and_state(tmp_path) -> None:
    denied = command_denied(
        "rm -rf /",
        deny_patterns=[re.compile(r"\brm\s+[^\n]*\s/(?:\s|$|\*)")],
    )
    assert denied is not None
    assert command_denied("cat /var/log/app.log") is None

    ok = run_command("printf hello", timeout_seconds=5, max_output_chars=100)
    assert ok["status"] == "succeeded"
    assert ok["stdout"] == "hello"

    truncated = run_command(
        "printf 0123456789", timeout_seconds=5, max_output_chars=5
    )
    assert truncated["truncated"] is True
    assert len(truncated["stdout"]) == 5

    blocked = run_command(
        "rm -rf /",
        timeout_seconds=5,
        max_output_chars=100,
        deny_patterns=[re.compile(r"\brm\s+[^\n]*\s/(?:\s|$|\*)")],
    )
    assert blocked["status"] == "failed"
    assert "拒绝" in blocked["error"]

    not_allowed = run_command(
        "printf hello",
        timeout_seconds=5,
        max_output_chars=100,
        allow_patterns=[re.compile(r"^hostname$")],
    )
    assert not_allowed["status"] == "failed"
    assert "允许" in not_allowed["error"]

    timed = run_command(
        'python3 -c "import time; time.sleep(3)"',
        timeout_seconds=1,
        max_output_chars=100,
    )
    assert timed["status"] == "timeout"
    assert "超时" in timed["error"]

    state_dir = tmp_path / "state"
    path = state_dir / "session.json"
    _write_state(
        path,
        {
            "server": "http://127.0.0.1:8000",
            "session_token": "token-value",
            "endpoint_id": "endpoint-1",
        },
    )
    mode = stat.S_IMODE(os.stat(path).st_mode)
    assert mode == 0o600
    assert stat.S_IMODE(os.stat(state_dir).st_mode) == 0o700
    assert _read_state(path)["session_token"] == "token-value"

    client = AgentClient.from_state(state_dir, server="http://fallback")
    assert client.server == "http://127.0.0.1:8000"
    assert client.endpoint_id == "endpoint-1"

    with pytest.raises(AgentClientError):
        AgentClient(server="http://x", session_token="t", deny_patterns=["("])

    executed = client.execute(
        {
            "command": "printf client",
            "timeout_seconds": 5,
            "max_output_chars": 4,
        }
    )
    assert executed["status"] == "succeeded"
    assert executed["truncated"] is True

