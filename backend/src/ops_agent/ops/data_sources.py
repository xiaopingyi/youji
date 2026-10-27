"""数据库数据源：只读连接、SQL/Redis 查询与执行记录。

安全边界是确定性的：单语句、只读事务、行数/耗时上限、Redis 命令白名单。
查询结果只返回给本次调用，不落库；执行记录只保存脱敏语句与统计信息。
"""

from __future__ import annotations

import hashlib
import json
import re
import socket
import time
from dataclasses import dataclass
from typing import Any, Mapping

from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL
from sqlalchemy.exc import SQLAlchemyError

from core.audit import audit_actor_id
from core.redaction import redact_text
from core.secret_store import SecretBox

SUPPORTED_KINDS = ("postgres", "mysql", "sqlite", "redis")
KIND_LABELS = {
    "postgres": "PostgreSQL",
    "mysql": "MySQL/MariaDB",
    "sqlite": "SQLite",
    "redis": "Redis",
}
DEFAULT_PORTS = {"postgres": 5432, "mysql": 3306, "redis": 6379}
MAX_STATEMENT_CHARS = 8000
MAX_PARAMS = 50
MAX_CELL_CHARS = 2000
MAX_RESULT_CHARS = 400_000
DEFAULT_MAX_ROWS = 200
MAX_MAX_ROWS = 1000
DEFAULT_TIMEOUT_SECONDS = 15
MAX_TIMEOUT_SECONDS = 60

_SQL_ALLOWED_LEADING = {
    "select",
    "with",
    "show",
    "explain",
    "describe",
    "desc",
    "values",
}
_SQL_WRITE_KEYWORDS = (
    "insert",
    "update",
    "delete",
    "merge",
    "upsert",
    "replace",
    "drop",
    "alter",
    "create",
    "truncate",
    "grant",
    "revoke",
    "call",
    "exec",
    "execute",
    "copy",
    "load",
    "lock",
    "unlock",
    "set",
    "reset",
    "vacuum",
    "analyze",
    "reindex",
    "cluster",
    "refresh",
    "attach",
    "detach",
    "pragma",
    "into",
)
_SQL_DANGEROUS_FUNCTIONS = (
    "pg_sleep",
    "pg_terminate_backend",
    "pg_cancel_backend",
    "pg_read_file",
    "pg_read_binary_file",
    "pg_ls_dir",
    "lo_import",
    "lo_export",
    "dblink",
    "load_extension",
    "writefile",
    "readfile",
    "benchmark",
    "sleep",
)
_REDIS_ALLOWED = {
    "PING",
    "INFO",
    "DBSIZE",
    "SCAN",
    "GET",
    "MGET",
    "STRLEN",
    "TYPE",
    "TTL",
    "PTTL",
    "EXISTS",
    "HGET",
    "HMGET",
    "HGETALL",
    "HKEYS",
    "HVALS",
    "HLEN",
    "HEXISTS",
    "LRANGE",
    "LLEN",
    "LINDEX",
    "SMEMBERS",
    "SCARD",
    "SISMEMBER",
    "ZRANGE",
    "ZREVRANGE",
    "ZCARD",
    "ZSCORE",
    "ZRANK",
    "XRANGE",
    "XREVRANGE",
    "XLEN",
    "MEMORY",
    "SLOWLOG",
    "CLIENT",
    "COMMAND",
    "TIME",
    "LASTSAVE",
    "ROLE",
}
_REDIS_SUBCOMMAND_ALLOWED = {
    "MEMORY": {"USAGE", "STATS", "DOCTOR"},
    "SLOWLOG": {"GET", "LEN"},
    "CLIENT": {"LIST", "INFO"},
    "COMMAND": {"COUNT", "INFO", "DOCS"},
}


class DataSourceError(RuntimeError):
    pass


@dataclass(frozen=True)
class QueryResult:
    columns: list[str]
    rows: list[list[Any]]
    row_count: int
    truncated: bool
    elapsed_ms: int


def validate_kind(value: Any) -> str:
    kind = str(value or "").strip().lower()
    if kind not in SUPPORTED_KINDS:
        raise DataSourceError(
            "数据源类型只能是 postgres、mysql、sqlite 或 redis"
        )
    return kind


def _strip_sql_literals(sql: str) -> str:
    """把字符串/注释替换为空格，避免把其中的关键字当成真实语法。"""
    output: list[str] = []
    index = 0
    length = len(sql)
    while index < length:
        char = sql[index]
        nxt = sql[index + 1] if index + 1 < length else ""
        if char == "-" and nxt == "-":
            while index < length and sql[index] != "\n":
                output.append(" ")
                index += 1
            continue
        if char == "/" and nxt == "*":
            output.extend("  ")
            index += 2
            while index < length and not (
                sql[index] == "*" and index + 1 < length and sql[index + 1] == "/"
            ):
                output.append(" ")
                index += 1
            output.extend("  ")
            index = min(length, index + 2)
            continue
        if char in {"'", '"', "`"}:
            quote = char
            output.append(" ")
            index += 1
            while index < length:
                if sql[index] == quote:
                    if index + 1 < length and sql[index + 1] == quote:
                        output.extend("  ")
                        index += 2
                        continue
                    output.append(" ")
                    index += 1
                    break
                if sql[index] == "\\" and index + 1 < length:
                    output.extend("  ")
                    index += 2
                    continue
                output.append(" ")
                index += 1
            continue
        output.append(char)
        index += 1
    return "".join(output)


def validate_sql(statement: str) -> str:
    value = str(statement or "").strip()
    if not value:
        raise DataSourceError("查询语句不能为空")
    if len(value) > MAX_STATEMENT_CHARS:
        raise DataSourceError(f"查询语句不能超过 {MAX_STATEMENT_CHARS} 字符")
    stripped = _strip_sql_literals(value)
    first = re.match(r"\s*([a-zA-Z]+)", stripped)
    if first is None or first.group(1).lower() not in _SQL_ALLOWED_LEADING:
        raise DataSourceError(
            "只允许 SELECT/WITH/SHOW/EXPLAIN/DESCRIBE/VALUES 只读查询"
        )
    # 只允许一个语句；末尾分号可以保留。
    semicolon = stripped.find(";")
    if semicolon >= 0 and stripped[semicolon + 1 :].strip():
        raise DataSourceError("一次只能执行一条语句")
    lowered = stripped.lower()
    for keyword in _SQL_WRITE_KEYWORDS:
        if re.search(rf"\b{keyword}\b", lowered):
            raise DataSourceError(f"只读查询不允许使用 {keyword.upper()}")
    for function in _SQL_DANGEROUS_FUNCTIONS:
        if re.search(rf"\b{function}\s*\(", lowered):
            raise DataSourceError(f"只读查询不允许调用 {function}")
    return value


def validate_redis(statement: str) -> list[str]:
    value = str(statement or "").strip()
    if not value:
        raise DataSourceError("Redis 命令不能为空")
    if "\n" in value or ";" in value:
        raise DataSourceError("一次只能执行一条 Redis 命令")
    parts = value.split()
    if not parts or len(parts) > 12:
        raise DataSourceError("Redis 命令格式不正确")
    command = parts[0].upper()
    if command not in _REDIS_ALLOWED:
        raise DataSourceError(f"Redis 命令 {command} 不在只读白名单内")
    allowed_sub = _REDIS_SUBCOMMAND_ALLOWED.get(command)
    if allowed_sub is not None:
        if len(parts) < 2 or parts[1].upper() not in allowed_sub:
            raise DataSourceError(
                f"Redis {command} 只允许 {'/'.join(sorted(allowed_sub))}"
            )
    if any(len(item) > 500 for item in parts):
        raise DataSourceError("Redis 命令参数过长")
    return parts


def validate_query(kind: str, statement: str) -> Any:
    if kind == "redis":
        return validate_redis(statement)
    return validate_sql(statement)


def _params_digest(params: Mapping[str, Any] | None) -> str | None:
    if not params:
        return None
    payload = json.dumps(
        {str(key): str(value) for key, value in params.items()},
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _clean_params(params: Mapping[str, Any] | None) -> dict[str, Any]:
    if not params:
        return {}
    if len(params) > MAX_PARAMS:
        raise DataSourceError(f"参数不能超过 {MAX_PARAMS} 个")
    cleaned: dict[str, Any] = {}
    for key, value in params.items():
        name = str(key)
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", name):
            raise DataSourceError(f"参数名不合法：{name}")
        if value is not None and not isinstance(
            value, (str, int, float, bool)
        ):
            raise DataSourceError(f"参数 {name} 只能是字符串、数字、布尔或空值")
        cleaned[name] = value
    return cleaned


def _cell(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        if isinstance(value, str) and len(value) > MAX_CELL_CHARS:
            return value[:MAX_CELL_CHARS] + "…（已截断）"
        return value
    if isinstance(value, (bytes, bytearray, memoryview)):
        data = bytes(value)
        return f"<binary {len(data)} bytes>"
    if hasattr(value, "isoformat"):
        return value.isoformat()
    text_value = str(value)
    return text_value[:MAX_CELL_CHARS]


def _engine_url(record: Any, password: str | None) -> URL:
    kind = str(record.kind)
    if kind == "sqlite":
        return URL.create("sqlite", database=str(record.endpoint))
    if kind == "postgres":
        return URL.create(
            "postgresql+psycopg",
            username=record.username or None,
            password=password or None,
            host=record.endpoint,
            port=int(record.port or DEFAULT_PORTS["postgres"]),
            database=record.database or "postgres",
        )
    if kind == "mysql":
        return URL.create(
            "mysql+pymysql",
            username=record.username or None,
            password=password or None,
            host=record.endpoint,
            port=int(record.port or DEFAULT_PORTS["mysql"]),
            database=record.database or None,
        )
    raise DataSourceError(f"不支持的数据源类型：{kind}")


def _read_only_sql(connection: Any, kind: str, timeout_seconds: int) -> None:
    if kind == "sqlite":
        connection.exec_driver_sql("PRAGMA query_only = ON")
        raw = connection.connection.driver_connection
        deadline = time.monotonic() + timeout_seconds
        if hasattr(raw, "set_progress_handler"):
            raw.set_progress_handler(
                lambda: 1 if time.monotonic() > deadline else 0, 10_000
            )
        return
    if kind == "postgres":
        connection.exec_driver_sql("SET TRANSACTION READ ONLY")
        connection.exec_driver_sql(
            f"SET LOCAL statement_timeout = {int(timeout_seconds) * 1000}"
        )
        return
    if kind == "mysql":
        connection.exec_driver_sql(
            f"SET SESSION MAX_EXECUTION_TIME = {int(timeout_seconds) * 1000}"
        )
        connection.exec_driver_sql("SET SESSION TRANSACTION READ ONLY")
        return


def execute_sql(
    record: Any,
    password: str | None,
    statement: str,
    params: Mapping[str, Any] | None,
    *,
    max_rows: int,
    timeout_seconds: int,
) -> QueryResult:
    kind = str(record.kind)
    started = time.perf_counter()
    try:
        engine = create_engine(
            _engine_url(record, password),
            pool_pre_ping=True,
            connect_args=(
                {"timeout": timeout_seconds}
                if kind == "sqlite"
                else {"connect_timeout": timeout_seconds}
            ),
        )
    except ModuleNotFoundError as exc:
        raise DataSourceError(
            f"缺少 {KIND_LABELS.get(kind, kind)} 驱动：{exc.name}"
        ) from exc
    except Exception as exc:  # noqa: BLE001 - 连接配置错误统一转成可读信息
        raise DataSourceError(f"创建数据库连接失败：{exc}") from exc
    try:
        with engine.connect() as connection:
            _read_only_sql(connection, kind, timeout_seconds)
            result = connection.execute(text(statement), dict(params or {}))
            if not result.returns_rows:
                raise DataSourceError("该语句没有返回结果集")
            columns = [str(item) for item in result.keys()]
            fetched = result.fetchmany(max_rows + 1)
            truncated = len(fetched) > max_rows
            rows = [
                [_cell(item) for item in row] for row in fetched[:max_rows]
            ]
            connection.rollback()
    except DataSourceError:
        raise
    except SQLAlchemyError as exc:
        raise DataSourceError(redact_text(str(exc))[:800]) from exc
    finally:
        engine.dispose()
    elapsed = int((time.perf_counter() - started) * 1000)
    return QueryResult(
        columns=columns,
        rows=rows,
        row_count=len(rows),
        truncated=truncated,
        elapsed_ms=elapsed,
    )


def _redis_command(parts: list[str]) -> bytes:
    chunks = [f"*{len(parts)}\r\n".encode("utf-8")]
    for item in parts:
        data = item.encode("utf-8")
        chunks.append(f"${len(data)}\r\n".encode("utf-8"))
        chunks.append(data + b"\r\n")
    return b"".join(chunks)


def _redis_read(sock: socket.socket, deadline: float) -> Any:
    def read_line() -> bytes:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise DataSourceError("Redis 查询超时")
        sock.settimeout(remaining)
        buffer = bytearray()
        while True:
            chunk = sock.recv(1)
            if not chunk:
                raise DataSourceError("Redis 连接已关闭")
            buffer.extend(chunk)
            if buffer.endswith(b"\r\n"):
                return bytes(buffer[:-2])

    prefix = sock.recv(1)
    if not prefix:
        raise DataSourceError("Redis 连接已关闭")
    if prefix == b"+":
        return read_line().decode("utf-8", errors="replace")
    if prefix == b"-":
        raise DataSourceError(read_line().decode("utf-8", errors="replace"))
    if prefix == b":":
        return int(read_line())
    if prefix == b"$":
        length = int(read_line())
        if length < 0:
            return None
        data = bytearray()
        while len(data) < length + 2:
            chunk = sock.recv(length + 2 - len(data))
            if not chunk:
                raise DataSourceError("Redis 连接已关闭")
            data.extend(chunk)
        return bytes(data[:length]).decode("utf-8", errors="replace")
    if prefix == b"*":
        count = int(read_line())
        if count < 0:
            return None
        return [_redis_read(sock, deadline) for _ in range(count)]
    raise DataSourceError("Redis 返回了无法识别的响应")


def _redis_rows(command: str, payload: Any) -> tuple[list[str], list[list[Any]]]:
    if command == "INFO" and isinstance(payload, str):
        rows = []
        for line in payload.splitlines():
            if not line or line.startswith("#") or ":" not in line:
                continue
            key, value = line.split(":", 1)
            rows.append([key, value])
        return ["field", "value"], rows
    if command == "SCAN" and isinstance(payload, list) and len(payload) == 2:
        cursor, keys = payload
        items = keys if isinstance(keys, list) else []
        return ["cursor", "key"], [[cursor, key] for key in items]
    if isinstance(payload, list):
        return ["index", "value"], [[index, item] for index, item in enumerate(payload)]
    return ["value"], [[payload]]


def execute_redis(
    record: Any,
    password: str | None,
    parts: list[str],
    *,
    timeout_seconds: int,
) -> QueryResult:
    started = time.perf_counter()
    deadline = time.monotonic() + timeout_seconds
    host = str(record.endpoint)
    port = int(record.port or DEFAULT_PORTS["redis"])
    try:
        with socket.create_connection((host, port), timeout=timeout_seconds) as sock:
            if password:
                auth = ["AUTH", str(record.username), password] if record.username else ["AUTH", password]
                sock.sendall(_redis_command(auth))
                _redis_read(sock, deadline)
            database = (record.options or {}).get("database")
            if database not in (None, "", 0, "0"):
                sock.sendall(_redis_command(["SELECT", str(database)]))
                _redis_read(sock, deadline)
            sock.sendall(_redis_command(parts))
            payload = _redis_read(sock, deadline)
    except DataSourceError:
        raise
    except OSError as exc:
        raise DataSourceError(f"连接 Redis 失败：{exc}") from exc
    command = parts[0].upper()
    columns, rows = _redis_rows(command, payload)
    elapsed = int((time.perf_counter() - started) * 1000)
    return QueryResult(
        columns=columns,
        rows=rows,
        row_count=len(rows),
        truncated=False,
        elapsed_ms=elapsed,
    )


def test_connection(record: Any, password: str | None) -> dict[str, Any]:
    kind = str(record.kind)
    started = time.perf_counter()
    if kind == "redis":
        result = execute_redis(
            record, password, ["PING"], timeout_seconds=10
        )
    else:
        result = execute_sql(
            record,
            password,
            "SELECT 1 AS ok",
            None,
            max_rows=1,
            timeout_seconds=10,
        )
    return {
        "ok": True,
        "kind": kind,
        "latency_ms": int((time.perf_counter() - started) * 1000),
        "columns": result.columns,
        "row_count": result.row_count,
    }


class DataSourceService:
    def __init__(self, repo: Any, secret_box: SecretBox | None = None) -> None:
        self.repo = repo
        self.secret_box = secret_box or SecretBox()

    def list(self, workspace_id: str) -> list[Any]:
        return self.repo.list_data_sources(workspace_id=workspace_id)

    def get(self, source_id: str) -> Any | None:
        return self.repo.get_data_source(source_id)

    def create(self, payload: Mapping[str, Any]) -> Any:
        kind = validate_kind(payload.get("kind"))
        name = str(payload.get("name") or "").strip()
        endpoint = str(payload.get("endpoint") or "").strip()
        if not name:
            raise DataSourceError("数据源名称不能为空")
        if not endpoint:
            raise DataSourceError("数据源地址不能为空")
        if kind == "sqlite" and not endpoint.startswith("/"):
            raise DataSourceError("SQLite 数据源必须使用绝对路径")
        password = str(payload.get("password") or "") or None
        record = self.repo.create_data_source(
            name=name,
            kind=kind,
            endpoint=endpoint,
            port=_optional_int(payload.get("port")),
            database=_optional_text(payload.get("database")),
            username=_optional_text(payload.get("username")),
            password_ciphertext=self.secret_box.encrypt(password),
            options=dict(payload.get("options") or {}),
            workspace_id=str(payload.get("workspace_id") or ""),
            server_id=_optional_text(payload.get("server_id")),
            enabled=bool(payload.get("enabled", True)),
        )
        return record

    def update(self, source_id: str, payload: Mapping[str, Any]) -> Any | None:
        record = self.repo.get_data_source(source_id)
        if record is None:
            return None
        fields: dict[str, Any] = {}
        if payload.get("name") is not None:
            name = str(payload["name"]).strip()
            if not name:
                raise DataSourceError("数据源名称不能为空")
            fields["name"] = name
        if payload.get("kind") is not None:
            fields["kind"] = validate_kind(payload["kind"])
        if payload.get("endpoint") is not None:
            endpoint = str(payload["endpoint"]).strip()
            if not endpoint:
                raise DataSourceError("数据源地址不能为空")
            fields["endpoint"] = endpoint
        effective_kind = str(fields.get("kind") or record.kind)
        effective_endpoint = str(fields.get("endpoint") or record.endpoint)
        if effective_kind == "sqlite" and not effective_endpoint.startswith("/"):
            raise DataSourceError("SQLite 数据源必须使用绝对路径")
        if "port" in payload:
            fields["port"] = _optional_int(payload.get("port"))
        if "database" in payload:
            fields["database"] = _optional_text(payload.get("database"))
        if "username" in payload:
            fields["username"] = _optional_text(payload.get("username"))
        if "password" in payload:
            password = str(payload.get("password") or "") or None
            fields["password_ciphertext"] = self.secret_box.encrypt(password)
        if payload.get("options") is not None:
            fields["options"] = dict(payload["options"])
        if "server_id" in payload:
            fields["server_id"] = _optional_text(payload.get("server_id"))
        if payload.get("enabled") is not None:
            fields["enabled"] = bool(payload["enabled"])
        return self.repo.update_data_source(source_id, **fields)

    def delete(self, source_id: str) -> bool:
        return self.repo.delete_data_source(source_id)

    def _password(self, record: Any) -> str | None:
        return (
            self.secret_box.decrypt(record.password_ciphertext)
            if record.password_ciphertext
            else None
        )

    def test(self, source_id: str) -> dict[str, Any]:
        record = self.repo.get_data_source(source_id)
        if record is None:
            raise DataSourceError("数据源不存在")
        if not record.enabled:
            raise DataSourceError("数据源已停用")
        try:
            result = test_connection(record, self._password(record))
        except Exception as exc:  # noqa: BLE001 - 记录失败状态后继续抛出
            message = redact_text(str(exc))[:800]
            self.repo.mark_data_source(source_id, status="error", error=message)
            raise DataSourceError(message) from exc
        self.repo.mark_data_source(source_id, status="ok", error=None)
        return result

    def execute(
        self,
        source_id: str,
        statement: str,
        *,
        params: Mapping[str, Any] | None = None,
        max_rows: int = DEFAULT_MAX_ROWS,
        timeout_seconds: int = DEFAULT_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        record = self.repo.get_data_source(source_id)
        if record is None:
            raise DataSourceError("数据源不存在")
        if not record.enabled:
            raise DataSourceError("数据源已停用")
        kind = str(record.kind)
        bounded_rows = max(1, min(int(max_rows or DEFAULT_MAX_ROWS), MAX_MAX_ROWS))
        bounded_timeout = max(
            1, min(int(timeout_seconds or DEFAULT_TIMEOUT_SECONDS), MAX_TIMEOUT_SECONDS)
        )
        cleaned = _clean_params(params)
        redacted_statement = redact_text(str(statement or "").strip())[:MAX_STATEMENT_CHARS]
        started = time.perf_counter()
        try:
            validated = validate_query(kind, statement)
            password = self._password(record)
            if kind == "redis":
                result = execute_redis(
                    record,
                    password,
                    validated,
                    timeout_seconds=bounded_timeout,
                )
            else:
                result = execute_sql(
                    record,
                    password,
                    validated,
                    cleaned,
                    max_rows=bounded_rows,
                    timeout_seconds=bounded_timeout,
                )
        except Exception as exc:  # noqa: BLE001 - 失败也要写执行记录
            message = redact_text(str(exc))[:800]
            elapsed = int((time.perf_counter() - started) * 1000)
            execution = self.repo.record_query_execution(
                data_source_id=record.id,
                workspace_id=record.workspace_id,
                kind=kind,
                statement=redacted_statement,
                params_digest=_params_digest(cleaned),
                status="failed",
                actor_id=audit_actor_id(),
                elapsed_ms=elapsed,
                error=message,
            )
            self.repo.mark_data_source(record.id, status="error", error=message)
            raise DataSourceError(message) from exc
        execution = self.repo.record_query_execution(
            data_source_id=record.id,
            workspace_id=record.workspace_id,
            kind=kind,
            statement=redacted_statement,
            params_digest=_params_digest(cleaned),
            status="succeeded",
            actor_id=audit_actor_id(),
            row_count=result.row_count,
            elapsed_ms=result.elapsed_ms,
            truncated=result.truncated,
        )
        self.repo.mark_data_source(record.id, status="ok", error=None)
        payload = {
            "execution_id": execution.id,
            "kind": kind,
            "columns": result.columns,
            "rows": result.rows,
            "row_count": result.row_count,
            "truncated": result.truncated,
            "elapsed_ms": result.elapsed_ms,
            "statement": redacted_statement,
        }
        encoded = json.dumps(payload, ensure_ascii=False, default=str)
        if len(encoded) > MAX_RESULT_CHARS:
            raise DataSourceError(
                "查询结果过大，请缩小查询范围或增加过滤条件后重试"
            )
        return payload


def _optional_int(value: Any) -> int | None:
    if value in (None, ""):
        return None
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise DataSourceError("端口必须是整数") from exc


def _optional_text(value: Any) -> str | None:
    text_value = str(value or "").strip()
    return text_value or None
