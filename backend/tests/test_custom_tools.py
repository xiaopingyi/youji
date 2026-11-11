import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from fakes import FakeRepo

from core.custom_tools import CustomToolService, custom_tool_digest
from core.secret_store import SecretBox
from ops_agent.settings_service import SettingsError
from core.tool_catalog import ToolCatalog
from ops_agent.tools import Tool


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        parsed = urlsplit(self.path)
        query = parse_qs(parsed.query)
        payload = {"path": parsed.path, "query": query}
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args) -> None:
        return


@pytest.fixture()
def http_url():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()


def make_service(tmp_path: Path) -> tuple[CustomToolService, FakeRepo]:
    repo = FakeRepo()
    return CustomToolService(repo, SecretBox(tmp_path / "settings.key")), repo


def test_custom_http_tool_builds_and_calls(http_url: str, tmp_path: Path) -> None:
    service, _ = make_service(tmp_path)
    created = service.create_tool(
        {
            "name": "echo_api",
            "description": "echo http",
            "method": "GET",
            "url": http_url + "/echo/{name}",
            "input_schema": {
                "type": "object",
                "properties": {"name": {"type": "string"}},
                "required": ["name"],
            },
            "allowed_hosts": ["127.0.0.1"],
            "read_only": True,
        }
    )
    assert created["has_headers"] is False

    tools = service.build_runtime_tools()
    tool = tools["custom__echo_api"]
    assert tool.requires_approval is False
    assert tool.source == "custom_http"
    assert tool.config_digest
    output = tool.runner({"name": "ops"}, None)
    payload = json.loads(output)
    assert payload["path"] == "/echo/ops"


def test_custom_write_tool_requires_approval_and_test_is_blocked(
    http_url: str, tmp_path: Path
) -> None:
    service, _ = make_service(tmp_path)
    record = service.create_tool(
        {
            "name": "write_api",
            "method": "POST",
            "url": http_url + "/write",
            "input_schema": {"type": "object", "properties": {}},
            "allowed_hosts": ["127.0.0.1"],
            "read_only": False,
        }
    )
    assert service.build_runtime_tools()["custom__write_api"].requires_approval is True
    result = service.test_tool(record["id"], {})
    assert result["ok"] is False
    assert "只读 GET" in result["error"]


def test_custom_tool_digest_tracks_schema_and_write_mode() -> None:
    record = SimpleNamespace(
        id="tool-1",
        name="echo_api",
        method="GET",
        url="http://127.0.0.1/echo",
        input_schema={"type": "object", "properties": {}},
        allowed_hosts=["127.0.0.1"],
        read_only=True,
        approval_mode="auto",
        version="1.0",
        domain="echo",
        tags=["test"],
    )
    original = custom_tool_digest(record)
    assert original == custom_tool_digest(SimpleNamespace(**vars(record)))

    record.input_schema = {
        "type": "object",
        "properties": {"name": {"type": "string"}},
    }
    assert custom_tool_digest(record) != original

    record.input_schema = {"type": "object", "properties": {}}
    record.read_only = False
    assert custom_tool_digest(record) != original

    assert custom_tool_digest(record, "cipher-a") != custom_tool_digest(record)
    assert custom_tool_digest(record, "cipher-a") == custom_tool_digest(
        record, "cipher-a"
    )


def test_custom_tool_headers_live_in_secrets(tmp_path: Path) -> None:
    from core.custom_tools import custom_tool_headers_ref

    service, repo = make_service(tmp_path)
    payload = {
        "name": "secret_api",
        "method": "GET",
        "url": "http://127.0.0.1:9/echo",
        "allowed_hosts": ["127.0.0.1"],
        "headers": {"Authorization": "Bearer token-value"},
        "input_schema": {"type": "object", "properties": {}},
    }
    created = service.create_tool(payload)
    ref = custom_tool_headers_ref(created["id"])
    assert ref in repo.secrets
    assert "Bearer token-value" not in json.dumps(repo.secrets)
    assert created["has_headers"] is True
    assert created["header_keys"] == ["Authorization"]

    updated = service.update_tool(created["id"], {"headers": {"X-Token": "v2"}})
    assert updated["header_keys"] == ["X-Token"]
    assert service.build_runtime_tools()["custom__secret_api"].config_digest

    cleared = service.update_tool(created["id"], {"clear_headers": True})
    assert cleared["has_headers"] is False
    assert ref not in repo.secrets

    again = service.create_tool({**payload, "name": "secret_api2"})
    again_ref = custom_tool_headers_ref(again["id"])
    assert again_ref in repo.secrets
    assert service.delete_tool(again["id"]) is True
    assert again_ref not in repo.secrets


def test_custom_tool_rejects_host_outside_allowlist(tmp_path: Path) -> None:
    service, _ = make_service(tmp_path)
    with pytest.raises(SettingsError):
        service.create_tool(
            {
                "name": "bad_host",
                "method": "GET",
                "url": "http://127.0.0.1:9999/echo",
                "allowed_hosts": ["example.com"],
            }
        )


def test_tool_catalog_descriptors_and_search() -> None:
    first = Tool(
        name="check_disk_usage",
        description="检查磁盘",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "ok",
        domain="server",
        tags=("disk", "readonly"),
    )
    second = Tool(
        name="custom__weather",
        description="查询天气",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "ok",
        source="custom_http",
        domain="http",
    )
    catalog = ToolCatalog({"check_disk_usage": first}, {"custom__weather": second})
    assert {item.name for item in catalog.descriptors()} == {
        "check_disk_usage",
        "custom__weather",
    }
    assert catalog.search("磁盘")[0].name == "check_disk_usage"
    with pytest.raises(ValueError):
        ToolCatalog({"check_disk_usage": first}, {"check_disk_usage": second})


def test_custom_tool_api_crud_masks_headers(tmp_path: Path) -> None:
    from fastapi.testclient import TestClient

    from ops_agent.api import create_app

    repo = FakeRepo()
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    client = TestClient(app)
    created = client.post(
        "/api/settings/custom-tools",
        json={
            "name": "example_api",
            "method": "GET",
            "url": "http://example.com/echo",
            "allowed_hosts": ["example.com"],
            "headers": {"Authorization": "Bearer secret"},
            "input_schema": {"type": "object", "properties": {}},
            "read_only": True,
        },
    )
    assert created.status_code == 201
    body = created.json()
    assert body["has_headers"] is True
    assert body["header_keys"] == ["Authorization"]
    assert "secret" not in created.text

    updated = client.put(
        f"/api/settings/custom-tools/{body['id']}",
        json={"read_only": False, "approval_mode": "always"},
    ).json()
    assert updated["read_only"] is False
    assert updated["approval_mode"] == "always"
    assert updated["has_headers"] is True

    assert client.delete(f"/api/settings/custom-tools/{body['id']}").status_code == 200
    assert client.get("/api/settings/custom-tools").json() == []


def test_tool_catalog_api_lists_builtin_and_external_tools(tmp_path: Path) -> None:
    from fastapi.testclient import TestClient

    from ops_agent.api import create_app

    repo = FakeRepo()
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    client = TestClient(app)
    client.post(
        "/api/settings/custom-tools",
        json={
            "name": "catalog_echo",
            "description": "目录测试工具",
            "method": "GET",
            "url": "http://example.com/echo",
            "allowed_hosts": ["example.com"],
            "input_schema": {"type": "object", "properties": {}},
            "read_only": True,
        },
    )

    response = client.get("/api/tools/catalog")

    assert response.status_code == 200
    tools = {tool["name"]: tool for tool in response.json()["tools"]}
    assert "check_disk_usage" in tools
    assert "list_running_services" in tools
    assert "custom__catalog_echo" in tools
    assert tools["custom__catalog_echo"]["defer_loading"] is True
    assert tools["check_disk_usage"]["defer_loading"] is False
    assert tools["custom__catalog_echo"]["source"] == "custom_http"


def test_tool_catalog_cache_invalidated_when_custom_tool_changes(tmp_path: Path) -> None:
    from fastapi.testclient import TestClient

    from ops_agent.api import create_app

    repo = FakeRepo()
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    client = TestClient(app)
    initial = client.get("/api/tools/catalog").json()
    assert "custom__late_tool" not in {tool["name"] for tool in initial["tools"]}

    created = client.post(
        "/api/settings/custom-tools",
        json={
            "name": "late_tool",
            "method": "GET",
            "url": "http://example.com/late",
            "allowed_hosts": ["example.com"],
            "input_schema": {"type": "object", "properties": {}},
        },
    )
    assert created.status_code == 201

    refreshed = client.get("/api/tools/catalog").json()
    assert "custom__late_tool" in {tool["name"] for tool in refreshed["tools"]}


def test_custom_tool_rejects_invalid_json_schema(tmp_path: Path) -> None:
    service, _ = make_service(tmp_path)
    with pytest.raises(SettingsError):
        service.create_tool(
            {
                "name": "bad_schema_tool",
                "description": "bad",
                "method": "GET",
                "url": "http://127.0.0.1:9/bad",
                "input_schema": {
                    "type": "object",
                    "properties": {"x": {"type": "nonsense"}},
                },
            }
        )
