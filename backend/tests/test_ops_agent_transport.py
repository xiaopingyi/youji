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
    append_job_output,
    authenticate,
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
    refresh_session,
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



def _serve_session_jobs(repo, token, stop, *, output="session-ok\n"):
    while not stop.is_set():
        job = claim_job(repo, token=token, wait_seconds=0)
        if job is None:
            time.sleep(0.02)
            continue
        submit_result(
            repo,
            token=token,
            job_id=job.id,
            status="succeeded",
            exit_code=0,
            stdout=output if job.kind == "session_exec" else "",
            stderr="",
        )


def test_agent_session_reuses_shell_and_reclaims_idle(tmp_path) -> None:
    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    repo.update_agent_endpoint(active.id, capabilities={"shell_session": True})
    configure_agent_gateway(repo)

    stop = threading.Event()
    server = threading.Thread(
        target=_serve_session_jobs, args=(repo, token, stop), daemon=True
    )
    server.start()
    try:
        first: dict[str, str] = {}

        def call() -> None:
            first["output"] = try_run_remote(
                "web-1", "echo one", timeout=5, max_output_chars=1000
            ) or ""

        thread = threading.Thread(target=call)
        thread.start()
        thread.join(timeout=10)
        assert first["output"] == "session-ok"

        session = repo.get_agent_session_by_endpoint(active.id)
        assert session is not None and session.status == "active"
        first_key = session.id

        second: dict[str, str] = {}

        def call_again() -> None:
            second["output"] = try_run_remote(
                "web-1", "echo two", timeout=5, max_output_chars=1000
            ) or ""

        thread = threading.Thread(target=call_again)
        thread.start()
        thread.join(timeout=10)
        assert second["output"] == "session-ok"

        jobs = repo.list_agent_jobs(endpoint_id=active.id, limit=100)
        opens = [job for job in jobs if job.kind == "session_open"]
        execs = [job for job in jobs if job.kind == "session_exec"]
        assert len(opens) == 1
        assert len(execs) == 2
        assert all(job.session_key == first_key for job in execs)

        # 超过空闲阈值后关闭旧会话并新建。
        repo.touch_agent_session(
            first_key,
            when=datetime.now(timezone.utc)
            - timedelta(seconds=agent_transport.AGENT_SESSION_IDLE_SECONDS + 5),
        )
        third: dict[str, str] = {}

        def call_third() -> None:
            third["output"] = try_run_remote(
                "web-1", "echo three", timeout=5, max_output_chars=1000
            ) or ""

        thread = threading.Thread(target=call_third)
        thread.start()
        thread.join(timeout=10)
        assert third["output"] == "session-ok"
        jobs = repo.list_agent_jobs(endpoint_id=active.id, limit=100)
        assert len([job for job in jobs if job.kind == "session_open"]) == 2
        assert len([job for job in jobs if job.kind == "session_close"]) >= 1
    finally:
        stop.set()
        server.join(timeout=2)


def test_persistent_shell_keeps_cwd_and_env() -> None:
    from ops_agent.agent_client import PersistentShell

    shell = PersistentShell()
    try:
        assert shell.alive
        first = shell.exec(
            "cd /tmp && export OPS_SESSION_TEST=42",
            timeout_seconds=5,
            max_output_chars=1000,
        )
        assert first["status"] == "succeeded"
        second = shell.exec(
            "echo $OPS_SESSION_TEST; pwd",
            timeout_seconds=5,
            max_output_chars=1000,
        )
        assert second["status"] == "succeeded"
        assert "42" in second["stdout"]
        assert "tmp" in second["stdout"]
        assert second["cwd"]
    finally:
        shell.close()


def test_persistent_shell_timeout_kills_session() -> None:
    from ops_agent.agent_client import PersistentShell

    shell = PersistentShell()
    try:
        result = shell.exec(
            "sleep 5", timeout_seconds=1, max_output_chars=1000
        )
        assert result["status"] == "timeout"
        assert shell.alive is False
    finally:
        shell.close()


def test_agent_execute_dispatches_session_jobs() -> None:
    from ops_agent.agent_client import AgentClient

    client = AgentClient(
        server="http://127.0.0.1:1",
        session_token="test-token",
        deny_patterns=(),
    )
    try:
        opened = client.execute({"kind": "session_open", "session_key": "s1"})
        assert opened["status"] == "succeeded"
        first = client.execute(
            {
                "kind": "session_exec",
                "session_key": "s1",
                "command": "export OPS_AGENT_CLIENT_TEST=7; cd /tmp",
            }
        )
        assert first["status"] == "succeeded"
        second = client.execute(
            {
                "kind": "session_exec",
                "session_key": "s1",
                "command": "echo $OPS_AGENT_CLIENT_TEST; pwd",
            }
        )
        assert second["status"] == "succeeded"
        assert "7" in second["stdout"]
        assert "tmp" in second["stdout"]
        closed = client.execute({"kind": "session_close", "session_key": "s1"})
        assert closed["status"] == "succeeded"
        missing = client.execute(
            {"kind": "session_exec", "session_key": "s1", "command": "echo x"}
        )
        assert missing["status"] == "failed"
        assert "会话" in missing["error"]
    finally:
        client.close_sessions()


def test_agent_api_exposes_session_job_kind(tmp_path) -> None:
    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    enqueue_job(
        repo,
        endpoint_id=active.id,
        command="",
        kind="session_open",
        session_key="session-1",
        timeout_seconds=5,
        max_output_chars=1000,
    )
    client = TestClient(create_app(repo=repo))
    claimed = client.post(
        "/api/agent/jobs/claim",
        json={"wait_seconds": 0},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert claimed.status_code == 200, claimed.text
    job = claimed.json()["job"]
    assert job["kind"] == "session_open"
    assert job["session_key"] == "session-1"
    assert job["command"] == ""


def test_agent_job_partial_output_and_refresh(tmp_path) -> None:
    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    job = enqueue_job(
        repo,
        endpoint_id=active.id,
        command="echo hi",
        timeout_seconds=5,
        max_output_chars=1000,
    )
    claimed = claim_job(repo, token=token)
    assert claimed is not None and claimed.id == job.id

    client = TestClient(create_app(repo=repo))
    pushed = client.post(
        f"/api/agent/jobs/{job.id}/output",
        json={"chunk": "hello"},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert pushed.status_code == 200, pushed.text
    assert pushed.json()["total_chars"] == 5

    submit_result(
        repo,
        token=token,
        job_id=job.id,
        status="succeeded",
        exit_code=0,
        stdout="hello",
    )
    assert repo.get_agent_job(job.id).partial_stdout is None

    _updated, new_token = refresh_session(repo, token=token)
    assert new_token and new_token != token
    with pytest.raises(AgentAuthError):
        authenticate(repo, token)
    assert authenticate(repo, new_token).id == active.id


def test_disable_rotate_delete_close_sessions(tmp_path, monkeypatch) -> None:
    repo, workspace, _other = _setup(tmp_path)
    active, _token = _enrolled(repo, workspace)
    calls: list[str] = []
    monkeypatch.setattr(
        agent_transport,
        "_close_active_sessions",
        lambda repo, endpoint_id: calls.append(endpoint_id),
    )
    update_endpoint(repo, active.id, enabled=False)
    assert calls == [active.id]
    update_endpoint(repo, active.id, enabled=True)
    rotate_endpoint(repo, active.id)
    assert calls[-1] == active.id
    delete_endpoint(repo, active.id)
    assert calls[-1] == active.id


def test_persistent_shell_streams_output_before_finish() -> None:
    from ops_agent.agent_client import PersistentShell

    shell = PersistentShell()
    chunks: list[str] = []
    try:
        result = shell.exec(
            "for i in 1 2 3; do echo $i; sleep 0.2; done",
            timeout_seconds=5,
            max_output_chars=1000,
            on_output=chunks.append,
        )
        assert result["status"] == "succeeded"
        assert "1" in "".join(chunks)
        assert "3" in "".join(chunks)
        assert "1\n2\n3" in result["stdout"].replace("\r", "")
    finally:
        shell.close()


def test_gateway_cancel_marks_job_and_closes_session(tmp_path) -> None:
    from core.loop import AgentCancelled
    from core.run_context import request_cancel, run_scope

    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    repo.update_agent_endpoint(active.id, capabilities={"shell_session": True})
    configure_agent_gateway(repo)
    session = repo.upsert_agent_session(
        id="sess-cancel",
        endpoint_id=active.id,
        workspace_id=workspace.id,
        server_alias="web-1",
        status="active",
        last_used_at=datetime.now(timezone.utc),
    )

    run_id = "run-cancel-1"
    outcome: dict[str, str] = {}

    def call() -> None:
        with run_scope(run_id, repo):
            try:
                try_run_remote(
                    "web-1", "sleep 60", timeout=30, max_output_chars=1000
                )
                outcome["result"] = "returned"
            except AgentCancelled as exc:
                outcome["cancelled"] = str(exc)

    thread = threading.Thread(target=call)
    thread.start()
    job = None
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        job = claim_job(repo, token=token)
        if job is not None:
            break
        time.sleep(0.02)
    assert job is not None and job.kind == "session_exec"
    assert job.session_key == session.id

    request_cancel(run_id)
    thread.join(timeout=10)

    assert "cancelled" in outcome, outcome
    assert repo.get_agent_job(job.id).status == "cancelled"
    assert repo.get_agent_session(session.id).status == "closed"


def test_gateway_cancel_before_claim_skips_job(tmp_path) -> None:
    from core.loop import AgentCancelled
    from core.run_context import request_cancel, run_scope

    repo, workspace, _other = _setup(tmp_path)
    active, _token = _enrolled(repo, workspace)
    repo.update_agent_endpoint(active.id, capabilities={"shell_session": True})
    configure_agent_gateway(repo)
    repo.upsert_agent_session(
        id="sess-queued",
        endpoint_id=active.id,
        workspace_id=workspace.id,
        server_alias="web-1",
        status="active",
        last_used_at=datetime.now(timezone.utc),
    )
    run_id = "run-cancel-queued"
    request_cancel(run_id)
    with run_scope(run_id, repo):
        with pytest.raises(AgentCancelled):
            try_run_remote("web-1", "sleep 60", timeout=30, max_output_chars=1000)

    jobs = list_jobs(repo, endpoint_id=active.id)
    execs = [job for job in jobs if job.kind == "session_exec"]
    assert len(execs) == 1 and execs[0].status == "cancelled"


def test_agent_api_job_status_and_cancel(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "agent.key"))
    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    job = enqueue_job(
        repo,
        endpoint_id=active.id,
        command="sleep 30",
        timeout_seconds=30,
    )
    client = TestClient(create_app(repo=repo))
    headers = {"Authorization": f"Bearer {token}"}
    claimed = client.post(
        "/api/agent/jobs/claim", json={"wait_seconds": 0}, headers=headers
    )
    assert claimed.status_code == 200
    assert claimed.json()["job"]["id"] == job.id

    repo.cancel_agent_job(job.id)
    status = client.get(f"/api/agent/jobs/{job.id}", headers=headers)
    assert status.status_code == 200, status.text
    assert status.json()["job"]["status"] == "cancelled"
    assert client.get(f"/api/agent/jobs/{job.id}").status_code == 401

    reported = client.post(
        f"/api/agent/jobs/{job.id}/result",
        json={
            "status": "cancelled",
            "exit_code": None,
            "stdout": "",
            "stderr": "",
            "error": "命令已取消",
            "truncated": False,
        },
        headers=headers,
    )
    assert reported.status_code == 200, reported.text
    assert reported.json()["job"]["status"] == "cancelled"


def test_agent_client_cancels_running_session_command(monkeypatch) -> None:
    from ops_agent.agent_client import AgentClient

    client = AgentClient(
        server="http://127.0.0.1:1",
        session_token="test-token",
        deny_patterns=(),
    )
    try:
        opened = client.execute({"kind": "session_open", "session_key": "s-cancel"})
        assert opened["status"] == "succeeded"
        monkeypatch.setattr(
            client, "job_status", lambda job_id: {"status": "cancelled"}
        )
        started = time.monotonic()
        result = client.execute(
            {
                "id": "job-session-cancel",
                "kind": "session_exec",
                "session_key": "s-cancel",
                "command": "sleep 30",
                "timeout_seconds": 30,
            }
        )
        assert result["status"] == "cancelled"
        assert time.monotonic() - started < 5
        assert "s-cancel" not in client.sessions
    finally:
        client.close_sessions()


def test_agent_client_cancels_running_one_shot_command(monkeypatch) -> None:
    from ops_agent.agent_client import AgentClient

    client = AgentClient(
        server="http://127.0.0.1:1",
        session_token="test-token",
        deny_patterns=(),
    )
    monkeypatch.setattr(
        client, "job_status", lambda job_id: {"status": "cancelled"}
    )
    started = time.monotonic()
    result = client.execute(
        {
            "id": "job-command-cancel",
            "kind": "command",
            "command": "sleep 30",
            "timeout_seconds": 30,
        }
    )
    assert result["status"] == "cancelled"
    assert time.monotonic() - started < 5


def test_agent_cancel_over_real_http(tmp_path, monkeypatch) -> None:
    import socket

    import uvicorn

    monkeypatch.setenv("OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "agent.key"))
    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    repo.update_agent_endpoint(active.id, capabilities={"shell_session": True})
    app = create_app(repo=repo)
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    )
    server_thread = threading.Thread(target=server.run, daemon=True)
    server_thread.start()
    deadline = time.monotonic() + 10
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.02)
    assert server.started

    from ops_agent.agent_client import AgentClient

    client = AgentClient(
        server=f"http://127.0.0.1:{port}",
        session_token=token,
        deny_patterns=(),
    )
    try:
        opened = client.execute({"kind": "session_open", "session_key": "s-http"})
        assert opened["status"] == "succeeded"
        job = enqueue_job(
            repo,
            endpoint_id=active.id,
            command="sleep 30",
            kind="session_exec",
            session_key="s-http",
            timeout_seconds=30,
            max_output_chars=1000,
        )
        claimed = client.claim(0)
        assert claimed is not None and claimed["id"] == job.id

        result: dict[str, Any] = {}

        def run() -> None:
            result["value"] = client.execute(claimed)

        thread = threading.Thread(target=run)
        thread.start()
        time.sleep(0.3)
        repo.cancel_agent_job(job.id)
        thread.join(timeout=10)

        assert result["value"]["status"] == "cancelled"
        assert client.sessions == {}
        assert client.job_status(job.id)["status"] == "cancelled"
    finally:
        client.close_sessions()
        server.should_exit = True
        server_thread.join(timeout=5)


def _serve_app(app):
    import socket

    import uvicorn

    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.02)
    assert server.started
    return server, thread, port


def test_agent_file_upload_round_trip_and_resume(tmp_path, monkeypatch) -> None:
    import hashlib
    import os
    from pathlib import Path

    from ops_agent.agent_client import AgentClient
    from ops_agent.ops.agent_transport import enqueue_upload_job

    monkeypatch.setenv("OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "agent.key"))
    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    repo.update_agent_endpoint(
        active.id, capabilities={"shell_session": True, "file_upload": True}
    )
    server, thread, port = _serve_app(create_app(repo=repo))
    client = AgentClient(
        server=f"http://127.0.0.1:{port}",
        session_token=token,
        deny_patterns=(),
    )
    try:
        source = tmp_path / "pkg.bin"
        data = os.urandom(5 * 1024 * 1024 + 123)
        source.write_bytes(data)
        remote_dir = tmp_path / "remote" / "upload"
        remote_dir.mkdir(parents=True)
        remote_path = str(remote_dir / "pkg.bin")
        temp_path = f"{remote_path}.upload-abc12345"
        digest = hashlib.sha256(data).hexdigest()

        job = enqueue_upload_job(
            repo,
            endpoint_id=active.id,
            local_path=source,
            remote_path=remote_path,
            temp_path=temp_path,
            total_bytes=len(data),
            sha256=digest,
            resume=False,
            timeout_seconds=60,
        )
        claimed = client.claim(0)
        assert claimed is not None and claimed["id"] == job.id
        assert claimed["kind"] == "file_upload"
        result = client.execute(claimed)
        assert result["status"] == "succeeded", result
        client.report(claimed["id"], result)

        assert Path(remote_path).read_bytes() == data
        assert not Path(temp_path).exists()
        stored = repo.get_agent_job(claimed["id"])
        assert stored.status == "succeeded"
        assert stored.progress_bytes == len(data)

        # 预置 300KB 临时文件，验证从断点续传。
        Path(temp_path).write_bytes(data[:300_000])
        offsets: list[int] = []
        original = client._download_upload

        def spy(job_id, offset, sink):
            offsets.append(offset)
            return original(job_id, offset, sink)

        client._download_upload = spy
        resumed = enqueue_upload_job(
            repo,
            endpoint_id=active.id,
            local_path=source,
            remote_path=remote_path,
            temp_path=temp_path,
            total_bytes=len(data),
            sha256=digest,
            resume=True,
            timeout_seconds=60,
        )
        claimed = client.claim(0)
        assert claimed is not None and claimed["id"] == resumed.id
        result = client.execute(claimed)
        assert result["status"] == "succeeded", result
        client.report(claimed["id"], result)
        assert offsets == [300_000]
        assert Path(remote_path).read_bytes() == data
        assert repo.get_agent_job(resumed.id).progress_bytes == len(data)

        # 临时文件内容损坏时校验失败并丢弃，避免下次一直从坏前缀续传。
        Path(temp_path).write_bytes(b"x" * 300_000)
        broken = enqueue_upload_job(
            repo,
            endpoint_id=active.id,
            local_path=source,
            remote_path=remote_path,
            temp_path=temp_path,
            total_bytes=len(data),
            sha256=digest,
            resume=True,
            timeout_seconds=60,
        )
        claimed = client.claim(0)
        assert claimed is not None and claimed["id"] == broken.id
        result = client.execute(claimed)
        assert result["status"] == "failed"
        assert "sha256" in (result.get("error") or "")
        assert not Path(temp_path).exists()
        assert Path(remote_path).read_bytes() == data
    finally:
        client.close_sessions()
        server.should_exit = True
        thread.join(timeout=5)


def test_upload_job_requires_capability_and_endpoint_ownership(tmp_path) -> None:
    import hashlib

    from ops_agent.ops.agent_transport import (
        enqueue_upload_job,
        upload_manifest,
    )

    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    source = tmp_path / "pkg.bin"
    source.write_bytes(b"data")
    with pytest.raises(AgentTransportError, match="版本过旧"):
        enqueue_upload_job(
            repo,
            endpoint_id=active.id,
            local_path=source,
            remote_path="/upload/pkg.bin",
            temp_path="/upload/pkg.bin.upload-12345678",
            total_bytes=4,
            sha256=hashlib.sha256(b"data").hexdigest(),
            resume=False,
        )

    repo.update_agent_endpoint(active.id, capabilities={"file_upload": True})
    job = enqueue_upload_job(
        repo,
        endpoint_id=active.id,
        local_path=source,
        remote_path="/upload/pkg.bin",
        temp_path="/upload/pkg.bin.upload-12345678",
        total_bytes=4,
        sha256=hashlib.sha256(b"data").hexdigest(),
        resume=False,
    )
    manifest = upload_manifest(repo, token=token, job_id=job.id)
    assert manifest["remote_path"] == "/upload/pkg.bin"
    assert manifest["total_bytes"] == 4
    assert "local_path" not in manifest

    _second, other_token = _enrolled(repo, workspace, alias="web-2")
    with pytest.raises(AgentJobError):
        upload_manifest(repo, token=other_token, job_id=job.id)


def test_agent_file_upload_cancel_keeps_temp(tmp_path, monkeypatch) -> None:
    import hashlib
    import os
    from pathlib import Path

    from ops_agent.agent_client import AgentClient
    from ops_agent.ops.agent_transport import enqueue_upload_job

    monkeypatch.setenv("OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "agent.key"))
    repo, workspace, _other = _setup(tmp_path)
    active, token = _enrolled(repo, workspace)
    repo.update_agent_endpoint(active.id, capabilities={"file_upload": True})
    server, thread, port = _serve_app(create_app(repo=repo))
    client = AgentClient(
        server=f"http://127.0.0.1:{port}",
        session_token=token,
        deny_patterns=(),
    )
    try:
        source = tmp_path / "big.bin"
        data = os.urandom(20 * 1024 * 1024)
        source.write_bytes(data)
        remote_dir = tmp_path / "remote" / "upload"
        remote_dir.mkdir(parents=True)
        remote_path = str(remote_dir / "big.bin")
        temp_path = f"{remote_path}.upload-cancel01"
        job = enqueue_upload_job(
            repo,
            endpoint_id=active.id,
            local_path=source,
            remote_path=remote_path,
            temp_path=temp_path,
            total_bytes=len(data),
            sha256=hashlib.sha256(data).hexdigest(),
            resume=False,
            timeout_seconds=60,
        )
        claimed = client.claim(0)
        assert claimed is not None

        def slow_download(job_id, offset, sink):
            with source.open("rb") as handle:
                handle.seek(offset)
                while True:
                    chunk = handle.read(256 * 1024)
                    if not chunk:
                        return
                    sink(chunk)
                    time.sleep(0.02)

        monkeypatch.setattr(client, "_download_upload", slow_download)
        result: dict[str, object] = {}

        def run() -> None:
            result["value"] = client.execute(claimed)

        worker = threading.Thread(target=run)
        worker.start()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                if Path(temp_path).stat().st_size > 0:
                    break
            except OSError:
                pass
            time.sleep(0.02)
        repo.cancel_agent_job(job.id)
        worker.join(timeout=10)

        assert result["value"]["status"] == "cancelled"
        assert Path(temp_path).exists()
        assert not Path(remote_path).exists()
    finally:
        client.close_sessions()
        server.should_exit = True
        thread.join(timeout=5)
