"""设置 API 的写入必须落进 settings.json，而不是只改数据库。"""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
from fakes import FakeRepo
from test_sqlite import make_sqlite_repo

from core.secret_store import SecretBox
from ops_agent.api import create_app


def _client(tmp_path: Path) -> tuple[TestClient, FakeRepo, SecretBox]:
    repo = FakeRepo()
    secret_box = SecretBox(tmp_path / "settings.key")
    return TestClient(create_app(repo=repo, secret_box=secret_box)), repo, secret_box


def _document(tmp_path: Path) -> dict:
    return json.loads((tmp_path / "settings.json").read_text(encoding="utf-8"))


def _provider_payload(**overrides):
    payload = {
        "name": "内网模型",
        "base_url": "http://10.0.0.1:10001/v1",
        "api_key": "super-secret",
        "model": "Qwen3.8-27B",
        "context_window": 32000,
        "max_output_tokens": 2048,
        "is_default": True,
        "enabled": True,
    }
    payload.update(overrides)
    return payload


def test_provider_api_writes_settings_file(tmp_path: Path) -> None:
    client, _, _ = _client(tmp_path)
    created = client.post(
        "/api/settings/model-providers", json=_provider_payload()
    )
    assert created.status_code == 201
    provider = created.json()

    text = (tmp_path / "settings.json").read_text(encoding="utf-8")
    document = json.loads(text)
    exported = document["models"]["providers"][0]
    assert exported["id"] == provider["id"]
    assert exported["apiKey"] == f"secret://model/{provider['id']}/apiKey"
    assert exported["models"][0]["id"] == "Qwen3.8-27B"
    assert document["models"]["default"]["providerId"] == provider["id"]
    assert "super-secret" not in text
    assert provider["has_api_key"] is True


def test_model_entry_update_reflects_in_file(tmp_path: Path) -> None:
    client, _, _ = _client(tmp_path)
    provider = client.post(
        "/api/settings/model-providers", json=_provider_payload()
    ).json()
    entry_id = provider["default_model_id"]

    updated = client.put(
        f"/api/settings/model-entries/{entry_id}",
        json={"context_window": 64000, "max_output_tokens": 4096},
    )
    assert updated.status_code == 200

    exported = _document(tmp_path)["models"]["providers"][0]["models"][0]
    assert exported["contextWindow"] == 64000
    assert exported["maxOutputTokens"] == 4096


def test_mcp_api_writes_refs_and_removes_on_delete(tmp_path: Path) -> None:
    client, _, _ = _client(tmp_path)
    created = client.post(
        "/api/settings/mcp-servers",
        json={
            "name": "demo",
            "command": "npx",
            "args": ["-y", "demo-mcp"],
            "env": {"TOKEN": "mcp-secret"},
        },
    )
    assert created.status_code == 201
    server = created.json()
    ref = f"secret://mcp/{server['id']}/TOKEN"

    text = (tmp_path / "settings.json").read_text(encoding="utf-8")
    exported = json.loads(text)["mcp"]["servers"][0]
    assert exported["env"] == {"TOKEN": ref}
    assert "mcp-secret" not in text

    updated = client.put(
        f"/api/settings/mcp-servers/{server['id']}",
        json={"env": {"TOKEN": "rotated", "NEW": "value"}},
    )
    assert updated.status_code == 200
    text = (tmp_path / "settings.json").read_text(encoding="utf-8")
    exported = json.loads(text)["mcp"]["servers"][0]
    assert set(exported["env"]) == {"TOKEN", "NEW"}
    assert "rotated" not in text and '"value"' not in text

    assert (
        client.delete(f"/api/settings/mcp-servers/{server['id']}").status_code
        == 200
    )
    assert json.loads(
        (tmp_path / "settings.json").read_text(encoding="utf-8")
    )["mcp"]["servers"] == []


def test_startup_applies_external_file_edit(tmp_path: Path) -> None:
    client, repo, secret_box = _client(tmp_path)
    provider = client.post(
        "/api/settings/model-providers", json=_provider_payload()
    ).json()

    document = _document(tmp_path)
    document["models"]["providers"][0]["name"] = "手工改名"
    (tmp_path / "settings.json").write_text(
        json.dumps(document, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    restarted = TestClient(create_app(repo=repo, secret_box=secret_box))
    with restarted:
        listed = restarted.get("/api/settings/model-providers").json()
    assert listed[0]["id"] == provider["id"]
    assert listed[0]["name"] == "手工改名"


def test_policy_and_runtime_api_write_file(tmp_path: Path) -> None:
    client, _, _ = _client(tmp_path)
    created = client.post(
        "/api/settings/command-policy/rules",
        json={
            "name": "禁止重启 nginx",
            "effect": "deny",
            "tools": ["restart_service"],
            "matcher": {"services": ["nginx*"]},
            "reason": "测试",
        },
    )
    assert created.status_code == 201
    rule = created.json()

    client.patch(
        "/api/settings/command-policy/enforcement",
        json={"enforcement": "observe"},
    )
    client.put(
        "/api/settings/tool-policy/run_shell",
        json={"effect": "ask", "risk_threshold": "medium", "enabled": True},
    )
    client.put(
        "/api/settings/defaults",
        json={
            "default_max_iterations": 7,
            "approval_ttl_minutes": 20,
            "context_max_tokens": 16000,
            "default_knowledge_scope": "restricted",
        },
    )

    document = _document(tmp_path)
    assert document["policies"]["enforcement"] == "observe"
    exported_rule = document["policies"]["commandRules"][0]
    assert exported_rule["id"] == rule["id"]
    assert exported_rule["effect"] == "deny"
    assert document["policies"]["tools"][0]["toolName"] == "run_shell"
    assert document["runtime"]["maxIterations"] == 7
    assert document["policies"]["approvalTtlMinutes"] == 20
    assert document["runtime"]["contextMaxTokens"] == 16000
    assert document["knowledge"]["scope"] == "restricted"

    client.delete(f"/api/settings/command-policy/rules/{rule['id']}")
    client.delete("/api/settings/tool-policy/run_shell")
    document = _document(tmp_path)
    assert document["policies"]["commandRules"] == []
    assert document["policies"]["tools"] == []


def test_sqlite_repository_projection_matches_file(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    client = TestClient(create_app(repo=repo))
    provider = client.post(
        "/api/settings/model-providers", json=_provider_payload()
    ).json()
    rule = client.post(
        "/api/settings/command-policy/rules",
        json={
            "name": "禁止格式化",
            "effect": "deny",
            "matcher": {"executables": ["mkfs"]},
            "reason": "保护磁盘",
        },
    ).json()

    document = _document(tmp_path)
    assert document["models"]["providers"][0]["id"] == provider["id"]
    assert document["policies"]["commandRules"][0]["id"] == rule["id"]
    assert repo.get_command_policy_rule(rule["id"]) is not None
    assert repo.get_model_provider(provider["id"]) is not None



def test_local_settings_api_writes_file(tmp_path: Path) -> None:
    client, _, _ = _client(tmp_path)
    root = tmp_path / "uploads"
    root.mkdir()
    payload = {
        "enabled": True,
        "mode": "auto",
        "roots": [
            {
                "path": str(root),
                "label": "构建产物",
                "read": True,
                "write": False,
                "upload": True,
            }
        ],
        "rules": [],
        "sensitive_paths": ["~/.ssh"],
        "limits": {
            "read_max_bytes": 2048,
            "write_max_bytes": 1024,
            "upload_max_bytes": 4096,
        },
    }
    updated = client.put("/api/settings/local", json=payload)
    assert updated.status_code == 200, updated.text
    exported = _document(tmp_path)["local"]
    assert exported["mode"] == "auto"
    assert exported["roots"][0]["path"] == str(root.resolve())
    assert exported["roots"][0]["upload"] is True
    assert exported["limits"]["uploadMaxBytes"] == 4096
    assert client.get("/api/settings/local").json()["mode"] == "auto"
