"""P3 数据库数据源：只读校验、SQLite/Redis 执行、执行记录与 API。"""

from __future__ import annotations

import socket
import sqlite3
import threading

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.secret_store import SecretBox
from ops_agent.api import create_app
from ops_agent.ops.data_sources import (
    DataSourceError,
    DataSourceService,
    execute_sql,
    validate_redis,
    validate_sql,
)
from ops_agent.repo import SqlRepository


def _make_sqlite(path) -> str:
    connection = sqlite3.connect(path)
    connection.execute("create table users (id integer, name text, note text)")
    connection.executemany(
        "insert into users values (?, ?, ?)",
        [
            (1, "alice", "ok"),
            (2, "bob", "password=abcd1234"),
            (3, "carol", "ok"),
        ],
    )
    connection.commit()
    connection.close()
    return str(path)


def _make_service(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'repo.db'}")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    workspace = repo.create_workspace(
        name="演示项目", description=None, folders=[], instructions=None, enabled=True
    )
    service = DataSourceService(repo, SecretBox(tmp_path / "secret.key"))
    return service, repo, workspace


def test_validate_sql_allows_reads_and_blocks_writes() -> None:
    assert validate_sql("select * from users where name = 'delete'")
    assert validate_sql("WITH t AS (SELECT 1) SELECT * FROM t")
    assert validate_sql("SHOW TABLES")
    assert validate_sql("select 1;")

    for statement in (
        "delete from users",
        "insert into users values (1)",
        "update users set name = 'x'",
        "drop table users",
        "select 1; delete from users",
        "select * from users into outfile '/tmp/x'",
        "select pg_sleep(10)",
        "select load_extension('x')",
        "",
    ):
        with pytest.raises(DataSourceError):
            validate_sql(statement)


def test_validate_redis_allowlist() -> None:
    assert validate_redis("ping") == ["ping"]
    assert validate_redis("SCAN 0 COUNT 10") == ["SCAN", "0", "COUNT", "10"]
    assert validate_redis("MEMORY USAGE key") == ["MEMORY", "USAGE", "key"]

    for statement in (
        "KEYS *",
        "SET key value",
        "DEL key",
        "FLUSHALL",
        "MONITOR",
        "EVAL 'return 1' 0",
        "MEMORY PURGE",
        "SLOWLOG RESET",
        "PING\nGET key",
        "PING; GET key",
    ):
        with pytest.raises(DataSourceError):
            validate_redis(statement)


def test_sqlite_query_rows_truncation_and_execution_record(tmp_path) -> None:
    db_path = _make_sqlite(tmp_path / "app.db")
    service, repo, workspace = _make_service(tmp_path)
    record = service.create(
        {
            "name": "本地 SQLite",
            "kind": "sqlite",
            "endpoint": db_path,
            "workspace_id": workspace.id,
        }
    )

    result = service.execute(record.id, "select id, name from users order by id")
    assert result["columns"] == ["id", "name"]
    assert result["rows"] == [[1, "alice"], [2, "bob"], [3, "carol"]]
    assert result["row_count"] == 3
    assert result["truncated"] is False
    assert result["execution_id"]

    limited = service.execute(
        record.id, "select * from users order by id", max_rows=2
    )
    assert limited["row_count"] == 2
    assert limited["truncated"] is True

    executions = repo.list_query_executions(record.id)
    assert len(executions) == 2
    assert all(item.status == "succeeded" for item in executions)
    # 结果不落库：执行记录里只有语句与统计信息。
    assert "alice" not in executions[0].statement
    assert executions[0].row_count == 2
    refreshed = repo.get_data_source(record.id)
    assert refreshed is not None
    assert refreshed.last_status == "ok"


def test_sqlite_query_only_blocks_writes_below_validation(tmp_path) -> None:
    db_path = _make_sqlite(tmp_path / "app.db")
    service, repo, workspace = _make_service(tmp_path)
    record = service.create(
        {
            "name": "本地 SQLite",
            "kind": "sqlite",
            "endpoint": db_path,
            "workspace_id": workspace.id,
        }
    )
    # 绕过语句校验，直接调用执行器：SQLite 的 query_only 仍然阻止写入。
    with pytest.raises(DataSourceError):
        execute_sql(
            record,
            None,
            "delete from users",
            None,
            max_rows=10,
            timeout_seconds=5,
        )
    assert service.execute(record.id, "select count(*) as n from users")["rows"] == [
        [3]
    ]


def test_failed_query_records_redacted_error_and_status(tmp_path) -> None:
    db_path = _make_sqlite(tmp_path / "app.db")
    service, repo, workspace = _make_service(tmp_path)
    record = service.create(
        {
            "name": "本地 SQLite",
            "kind": "sqlite",
            "endpoint": db_path,
            "workspace_id": workspace.id,
        }
    )
    with pytest.raises(DataSourceError):
        service.execute(record.id, "delete from users")

    executions = repo.list_query_executions(record.id)
    assert len(executions) == 1
    assert executions[0].status == "failed"
    assert executions[0].error
    refreshed = repo.get_data_source(record.id)
    assert refreshed is not None
    assert refreshed.last_status == "error"


def test_service_validation_and_update(tmp_path) -> None:
    service, _repo, workspace = _make_service(tmp_path)
    with pytest.raises(DataSourceError):
        service.create({"name": "", "kind": "sqlite", "endpoint": "/tmp/x", "workspace_id": workspace.id})
    with pytest.raises(DataSourceError):
        service.create({"name": "x", "kind": "sqlite", "endpoint": "relative.db", "workspace_id": workspace.id})
    with pytest.raises(DataSourceError):
        service.create({"name": "x", "kind": "oracle", "endpoint": "/tmp/x", "workspace_id": workspace.id})

    record = service.create(
        {
            "name": "本地 SQLite",
            "kind": "sqlite",
            "endpoint": _make_sqlite(tmp_path / "app.db"),
            "workspace_id": workspace.id,
            "password": "s3cret",
        }
    )
    assert record.password_ciphertext
    assert "s3cret" not in record.password_ciphertext

    with pytest.raises(DataSourceError):
        service.update(record.id, {"kind": "sqlite", "endpoint": "relative.db"})

    updated = service.update(record.id, {"name": "改名", "enabled": False})
    assert updated is not None
    assert updated.name == "改名"
    assert updated.enabled is False
    with pytest.raises(DataSourceError):
        service.execute(record.id, "select 1")
    assert service.delete(record.id) is True
    assert service.get(record.id) is None


class _FakeRedis:
    """最小 RESP 服务器，只实现只读白名单内的命令。"""

    def __init__(self) -> None:
        self._sock = socket.socket()
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(1)
        self.port = self._sock.getsockname()[1]
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while True:
            try:
                connection, _ = self._sock.accept()
            except OSError:
                return
            with connection:
                while True:
                    command = self._read_command(connection)
                    if command is None:
                        break
                    try:
                        connection.sendall(self._respond(command))
                    except OSError:
                        break

    @staticmethod
    def _read_line(connection: socket.socket) -> bytes:
        buffer = bytearray()
        while not buffer.endswith(b"\r\n"):
            chunk = connection.recv(1)
            if not chunk:
                return b""
            buffer.extend(chunk)
        return bytes(buffer[:-2])

    def _read_command(self, connection: socket.socket) -> list[str] | None:
        header = self._read_line(connection)
        if not header.startswith(b"*"):
            return None
        count = int(header[1:])
        parts: list[str] = []
        for _ in range(count):
            length_line = self._read_line(connection)
            length = int(length_line[1:])
            data = bytearray()
            while len(data) < length + 2:
                data.extend(connection.recv(length + 2 - len(data)))
            parts.append(bytes(data[:length]).decode("utf-8"))
        return parts

    @staticmethod
    def _respond(parts: list[str]) -> bytes:
        command = parts[0].upper()
        if command == "PING":
            return b"+PONG\r\n"
        if command in {"AUTH", "SELECT"}:
            return b"+OK\r\n"
        if command == "SCAN":
            return b"*2\r\n$1\r\n0\r\n*2\r\n$3\r\nfoo\r\n$3\r\nbar\r\n"
        if command == "GET":
            return b"$5\r\nvalue\r\n"
        if command == "INFO":
            payload = b"# Server\r\nredis_version:7.2.0\r\n"
            return b"$" + str(len(payload)).encode() + b"\r\n" + payload + b"\r\n"
        return b"-ERR unsupported command\r\n"

    def close(self) -> None:
        self._sock.close()


def test_redis_query_and_allowlist(tmp_path) -> None:
    server = _FakeRedis()
    try:
        service, repo, workspace = _make_service(tmp_path)
        record = service.create(
            {
                "name": "本地 Redis",
                "kind": "redis",
                "endpoint": "127.0.0.1",
                "port": server.port,
                "workspace_id": workspace.id,
                "password": "redis-secret",
            }
        )
        ping = service.execute(record.id, "PING")
        assert ping["rows"] == [["PONG"]]

        scan = service.execute(record.id, "SCAN 0")
        assert scan["columns"] == ["cursor", "key"]
        assert scan["rows"] == [["0", "foo"], ["0", "bar"]]

        info = service.execute(record.id, "INFO")
        assert ["redis_version", "7.2.0"] in info["rows"]

        with pytest.raises(DataSourceError):
            service.execute(record.id, "KEYS *")
        failed = repo.list_query_executions(record.id)
        assert failed[0].status == "failed"

        tested = service.test(record.id)
        assert tested["ok"] is True
    finally:
        server.close()


def _client(tmp_path, monkeypatch):
    monkeypatch.setenv("OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "api.key"))
    engine = create_engine(f"sqlite:///{tmp_path / 'api.db'}")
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
    repo.add_project_resource(workspace.id, "web-1")
    return TestClient(create_app(repo=repo)), repo, workspace, other


def test_data_source_api_crud_query_and_scope(tmp_path, monkeypatch) -> None:
    client, _repo, workspace, other = _client(tmp_path, monkeypatch)
    db_path = _make_sqlite(tmp_path / "api-app.db")

    created = client.post(
        "/api/ops/data-sources",
        json={
            "name": "业务库",
            "workspace_id": workspace.id,
            "kind": "sqlite",
            "endpoint": db_path,
            "server_id": "web-1",
        },
    )
    assert created.status_code == 201
    body = created.json()
    source_id = body["id"]
    assert body["kind_label"] == "SQLite"
    assert body["password_set"] is False
    assert body["server_id"] == "web-1"

    listed = client.get(
        "/api/ops/data-sources", params={"workspace_id": workspace.id}
    ).json()
    assert [item["id"] for item in listed] == [source_id]

    tested = client.post(f"/api/ops/data-sources/{source_id}/test")
    assert tested.status_code == 200
    assert tested.json()["ok"] is True

    queried = client.post(
        f"/api/ops/data-sources/{source_id}/query",
        json={"statement": "select id, name from users order by id", "max_rows": 2},
    )
    assert queried.status_code == 200
    assert queried.json()["row_count"] == 2
    assert queried.json()["truncated"] is True

    executions = client.get(
        f"/api/ops/data-sources/{source_id}/executions"
    ).json()
    assert len(executions) == 1
    assert executions[0]["status"] == "succeeded"

    blocked = client.post(
        f"/api/ops/data-sources/{source_id}/query",
        json={"statement": "delete from users"},
    )
    assert blocked.status_code == 400

    updated = client.patch(
        f"/api/ops/data-sources/{source_id}", json={"name": "业务库-只读"}
    )
    assert updated.status_code == 200
    assert updated.json()["name"] == "业务库-只读"

    # 服务器必须属于项目范围。
    rejected = client.post(
        "/api/ops/data-sources",
        json={
            "name": "越权",
            "workspace_id": workspace.id,
            "kind": "sqlite",
            "endpoint": db_path,
            "server_id": "web-2",
        },
    )
    assert rejected.status_code == 403

    missing_workspace = client.post(
        "/api/ops/data-sources",
        json={
            "name": "无项目",
            "workspace_id": "missing",
            "kind": "sqlite",
            "endpoint": db_path,
        },
    )
    assert missing_workspace.status_code == 404

    # 列表按项目隔离。
    other_list = client.get(
        "/api/ops/data-sources", params={"workspace_id": other.id}
    ).json()
    assert other_list == []

    deleted = client.delete(f"/api/ops/data-sources/{source_id}")
    assert deleted.status_code == 200
    assert deleted.json()["deleted"] is True
    assert client.get(f"/api/ops/data-sources/{source_id}").status_code == 404
