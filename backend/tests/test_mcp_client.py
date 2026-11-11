import os
import sys
from pathlib import Path
from types import SimpleNamespace

from core.mcp_client import (
    McpManager,
    McpStdioClient,
    McpToolInfo,
    mcp_environment,
    mcp_search_path,
    mcp_server_digest,
    mcp_tool_digest,
)
from core.secret_store import SecretBox

FAKE_SERVER = r'''
import json
import sys

TOOLS = [
    {
        "name": "echo",
        "description": "回显输入",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "write",
        "description": "写入内容",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
        },
        "annotations": {},
    },
]

for line in sys.stdin:
    try:
        message = json.loads(line)
    except json.JSONDecodeError:
        continue
    method = message.get("method")
    result = {}
    if method == "initialize":
        result = {
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "fake", "version": "1.0"},
        }
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        params = message.get("params") or {}
        if params.get("name") == "echo":
            text = (params.get("arguments") or {}).get("text", "")
            result = {"content": [{"type": "text", "text": "echo:" + text}], "isError": False}
        else:
            result = {"content": [{"type": "text", "text": "written"}], "isError": False}
    if "id" in message:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}) + "\n")
        sys.stdout.flush()
'''


ENV_SERVER = r'''
import json
import os
import sys

for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "initialize":
        result = {
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "env", "version": "1.0"},
        }
    elif method == "tools/list":
        result = {"tools": [{"name": "probe", "inputSchema": {"type": "object"}}]}
    elif method == "tools/call":
        key = (message.get("params") or {}).get("arguments", {}).get("key", "")
        result = {"content": [{"type": "text", "text": os.environ.get(key, "")}]}
    else:
        result = {}
    if "id" in message:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}) + "\n")
        sys.stdout.flush()
'''


def write_server(tmp_path: Path) -> Path:
    path = tmp_path / "fake_mcp_server.py"
    path.write_text(FAKE_SERVER)
    return path


def test_stdio_client_filters_inherited_secrets(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATABASE_URL", "postgres://secret")
    server = tmp_path / "env_mcp_server.py"
    server.write_text(ENV_SERVER)
    client = McpStdioClient(sys.executable, [str(server)], timeout_seconds=10)
    client.start()
    try:
        result = client.call_tool("probe", {"key": "OPS_AGENT_DATABASE_URL"})
        assert result["content"][0]["text"] == ""
    finally:
        client.close()


def test_stdio_client_lists_and_calls_tools(tmp_path: Path) -> None:
    server = write_server(tmp_path)
    client = McpStdioClient(sys.executable, [str(server)], timeout_seconds=10)
    client.start()
    try:
        tools = client.list_tools()
        assert [tool.name for tool in tools] == ["echo", "write"]
        assert tools[0].annotations["readOnlyHint"] is True
        result = client.call_tool("echo", {"text": "hello"})
        assert result["content"][0]["text"] == "echo:hello"
    finally:
        client.close()


def test_mcp_environment_does_not_inherit_secrets() -> None:
    base = {
        "PATH": "/usr/bin",
        "HOME": "/tmp/home",
        "OPENAI_API_KEY": "secret",
        "OPS_AGENT_DATABASE_URL": "postgres://secret",
        "SSH_AUTH_SOCK": "/tmp/agent.sock",
    }
    environment = mcp_environment({"TOKEN": "explicit"}, base=base)
    assert environment["PATH"].split(os.pathsep)[0] == "/usr/bin"
    assert environment["HOME"] == "/tmp/home"
    assert environment["TOKEN"] == "explicit"
    assert "OPENAI_API_KEY" not in environment
    assert "OPS_AGENT_DATABASE_URL" not in environment
    assert "SSH_AUTH_SOCK" not in environment


def test_mcp_search_path_appends_existing_user_bins(tmp_path: Path) -> None:
    (tmp_path / ".local" / "bin").mkdir(parents=True)
    result = mcp_search_path("/usr/bin:/bin", str(tmp_path)).split(os.pathsep)
    assert result[:2] == ["/usr/bin", "/bin"]
    assert str(tmp_path / ".local" / "bin") in result
    assert str(tmp_path / ".cargo" / "bin") not in result
    assert mcp_search_path("/usr/bin", None).split(os.pathsep).count("/usr/bin") == 1


def test_mcp_digest_tracks_config_and_schema() -> None:
    record = SimpleNamespace(
        id="server-1",
        name="fake",
        command="python",
        args=["server.py"],
        approval_mode="auto",
        allowed_tools=["echo"],
        trust_readonly_annotations=True,
        timeout_seconds=30,
    )
    info = McpToolInfo(
        name="echo",
        description="回显",
        input_schema={"type": "object", "properties": {"text": {"type": "string"}}},
        annotations={"readOnlyHint": True},
    )
    server = mcp_server_digest(record)
    tool = mcp_tool_digest(server, info)
    assert server == mcp_server_digest(SimpleNamespace(**vars(record)))
    assert tool == mcp_tool_digest(server, info)

    changed_args = SimpleNamespace(**{**vars(record), "args": ["other.py"]})
    assert mcp_server_digest(changed_args) != server
    assert mcp_server_digest(record, env_digest="changed") != server

    changed_schema = McpToolInfo(
        name="echo",
        description="回显",
        input_schema={
            "type": "object",
            "properties": {"text": {"type": "string"}, "extra": {"type": "string"}},
        },
        annotations={"readOnlyHint": True},
    )
    assert mcp_tool_digest(server, changed_schema) != tool

    assert mcp_server_digest(
        record, {"name": "fake", "version": "1.0"}
    ) != mcp_server_digest(record, {"name": "fake", "version": "2.0"})


def test_manager_requires_review_before_auto_approval(tmp_path: Path) -> None:
    server = write_server(tmp_path)
    record = SimpleNamespace(
        id="server-1",
        name="fake",
        command=sys.executable,
        args=[str(server)],
        enabled=True,
        approval_mode="auto",
        allowed_tools=[],
        trust_readonly_annotations=False,
        timeout_seconds=10,
    )
    manager = McpManager([record], SecretBox(tmp_path / "settings.key"))
    manager.start()
    try:
        assert set(manager.tools) == {"mcp__fake__echo", "mcp__fake__write"}
        # 自报 readOnlyHint 但没有被管理员显式审核：仍需审批。
        assert manager.tools["mcp__fake__echo"].requires_approval is True
        assert manager.tools["mcp__fake__echo"].read_only is False
        assert manager.tools["mcp__fake__echo"].config_digest
        assert manager.tools["mcp__fake__write"].requires_approval is True
        output = manager.tools["mcp__fake__echo"].runner({"text": "hi"}, None)
        assert output == "echo:hi"
    finally:
        manager.close()


def test_manager_allowlist_alone_does_not_trust_readonly_claim(tmp_path: Path) -> None:
    server = write_server(tmp_path)
    record = SimpleNamespace(
        id="server-1",
        name="fake",
        command=sys.executable,
        args=[str(server)],
        enabled=True,
        approval_mode="auto",
        allowed_tools=["echo"],
        trust_readonly_annotations=False,
        timeout_seconds=10,
    )
    manager = McpManager([record], SecretBox(tmp_path / "settings.key"))
    manager.start()
    try:
        assert manager.tools["mcp__fake__echo"].requires_approval is True
        assert manager.tools["mcp__fake__echo"].read_only is False
    finally:
        manager.close()


def test_manager_trusts_only_explicit_readonly_tools(tmp_path: Path) -> None:
    server = write_server(tmp_path)
    record = SimpleNamespace(
        id="server-1",
        name="fake",
        command=sys.executable,
        args=[str(server)],
        enabled=True,
        approval_mode="auto",
        allowed_tools=["echo"],
        trust_readonly_annotations=True,
        timeout_seconds=10,
    )
    manager = McpManager([record], SecretBox(tmp_path / "settings.key"))
    manager.start()
    try:
        assert set(manager.tools) == {"mcp__fake__echo"}
        assert manager.tools["mcp__fake__echo"].requires_approval is False
        assert manager.tools["mcp__fake__echo"].read_only is True
    finally:
        manager.close()


def _fake_record(tmp_path: Path, server_id: str, name: str, **overrides) -> SimpleNamespace:
    values = {
        "id": server_id,
        "name": name,
        "command": sys.executable,
        "args": [str(write_server(tmp_path))],
        "enabled": True,
        "approval_mode": "auto",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 10,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_manager_reload_reuses_unchanged_processes(tmp_path: Path) -> None:
    first = _fake_record(tmp_path, "s1", "fake")
    manager = McpManager([first], SecretBox(tmp_path / "settings.key"))
    manager.start()
    try:
        client = manager._states["s1"]["client"]
        assert manager.reload([first]) == []
        assert manager._states["s1"]["client"] is client
        assert set(manager.tools) == {"mcp__fake__echo", "mcp__fake__write"}
    finally:
        manager.close()


def test_manager_reload_adds_updates_and_removes_servers(tmp_path: Path) -> None:
    first = _fake_record(tmp_path, "s1", "fake")
    manager = McpManager([first], SecretBox(tmp_path / "settings.key"))
    manager.start()
    try:
        old_client = manager._states["s1"]["client"]

        second = _fake_record(tmp_path, "s2", "other")
        changes = manager.reload([first, second])
        assert changes == ["已加载 other"]
        assert {"mcp__fake__echo", "mcp__other__echo"} <= set(manager.tools)
        assert manager.tools["mcp__other__echo"].runner({"text": "x"}, None) == "echo:x"

        disabled = _fake_record(tmp_path, "s2", "other", enabled=False)
        changes = manager.reload([first, disabled])
        assert changes == ["已卸载 other"]
        assert "mcp__other__echo" not in manager.tools
        assert manager._states["s1"]["client"] is old_client

        tuned = _fake_record(tmp_path, "s1", "fake", timeout_seconds=20)
        changes = manager.reload([tuned])
        assert changes == ["配置变更，重启 fake"]
        assert manager._states["s1"]["client"] is not old_client
        assert manager.tools["mcp__fake__echo"].runner({"text": "y"}, None) == "echo:y"
    finally:
        manager.close()


def test_manager_reload_restarts_exited_process(tmp_path: Path) -> None:
    record = _fake_record(tmp_path, "s1", "fake")
    manager = McpManager([record], SecretBox(tmp_path / "settings.key"))
    manager.start()
    try:
        client = manager._states["s1"]["client"]
        client._process.kill()
        client._process.wait(timeout=10)
        assert client.alive is False
        assert manager.reload([record]) == ["进程已退出，重启 fake"]
        assert manager.tools["mcp__fake__echo"].runner({"text": "z"}, None) == "echo:z"
    finally:
        manager.close()


def test_manager_reload_skips_repeated_failed_starts(tmp_path: Path, monkeypatch) -> None:
    broken = _fake_record(tmp_path, "s1", "broken", command="/nonexistent-mcp-binary")
    manager = McpManager([broken], SecretBox(tmp_path / "settings.key"))
    manager.start()
    try:
        assert "s1" in manager.errors
        assert manager.reload([broken]) == []
        changed = _fake_record(tmp_path, "s1", "broken", command=sys.executable)
        assert manager.reload([changed]) == ["已加载 broken"]
        assert manager.errors == {}
    finally:
        manager.close()


def test_stdio_client_initialize_timeout_fails_fast() -> None:
    import time

    from core.mcp_client import McpError

    client = McpStdioClient(
        sys.executable,
        ["-c", "import time; time.sleep(30)"],
        timeout_seconds=30,
    )
    started = time.monotonic()
    raised = False
    try:
        client.start()
    except McpError:
        raised = True
    finally:
        client.close()
    assert raised
    # 初始化超时封顶 10s，避免拖住整次运行
    assert time.monotonic() - started < 12


def test_trust_readonly_without_allowlist_auto_approves_readonly(tmp_path: Path) -> None:
    server = write_server(tmp_path)
    record = SimpleNamespace(
        id="server-1",
        name="fake",
        command=sys.executable,
        args=[str(server)],
        enabled=True,
        approval_mode="auto",
        allowed_tools=[],
        trust_readonly_annotations=True,
        timeout_seconds=10,
    )
    manager = McpManager([record], SecretBox(tmp_path / "settings.key"))
    manager.start()
    try:
        assert set(manager.tools) == {"mcp__fake__echo", "mcp__fake__write"}
        echo = manager.tools["mcp__fake__echo"]
        assert echo.read_only is True
        assert echo.requires_approval is False
        assert echo.defer_loading is False
        write = manager.tools["mcp__fake__write"]
        assert write.requires_approval is True
        assert write.defer_loading is False
    finally:
        manager.close()
