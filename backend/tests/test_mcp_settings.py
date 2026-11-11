import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from core.secret_store import SecretBox


def make_client(tmp_path: Path) -> tuple[TestClient, FakeRepo]:
    repo = FakeRepo()
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    return TestClient(app), repo


def test_mcp_server_crud_masks_env(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    created = client.post(
        "/api/settings/mcp-servers",
        json={
            "name": "filesystem",
            "description": "本地文件工具",
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            "env": {"TOKEN": "secret"},
            "enabled": True,
            "approval_mode": "auto",
            "allowed_tools": ["read_file"],
            "trust_readonly_annotations": True,
            "timeout_seconds": 20,
        },
    )
    assert created.status_code == 201
    server = created.json()
    assert server["has_env"] is True
    assert server["env_keys"] == ["TOKEN"]
    assert server["preset_id"] is None
    assert server["trust_readonly_annotations"] is True
    assert "secret" not in created.text

    listed = client.get("/api/settings/mcp-servers").json()
    assert len(listed) == 1
    assert listed[0]["name"] == "filesystem"

    updated = client.put(
        f"/api/settings/mcp-servers/{server['id']}",
        json={
            "enabled": False,
            "allowed_tools": ["read_file", "list_directory"],
            "trust_readonly_annotations": False,
        },
    ).json()
    assert updated["enabled"] is False
    assert updated["allowed_tools"] == ["read_file", "list_directory"]
    assert updated["trust_readonly_annotations"] is False
    assert updated["has_env"] is True

    assert client.delete(f"/api/settings/mcp-servers/{server['id']}").status_code == 200
    assert client.get("/api/settings/mcp-servers").json() == []


def test_mcp_server_validation(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    assert (
        client.post(
            "/api/settings/mcp-servers",
            json={"name": "bad name", "command": "echo"},
        ).status_code
        == 400
    )
    assert (
        client.post(
            "/api/settings/mcp-servers",
            json={"name": "ok", "command": ""},
        ).status_code
        == 422
    )


def test_mcp_presets_list_without_secrets(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    presets = {item["id"]: item for item in client.get("/api/settings/mcp-presets").json()}
    assert {"email", "obsidian"} <= set(presets)
    assert "env" not in presets["email"]
    assert isinstance(presets["email"]["runtime_available"], bool)
    assert presets["obsidian"]["fields"][0]["kind"] == "directory"


def test_mcp_preset_install_email_encrypts_env(tmp_path: Path) -> None:
    client, repo = make_client(tmp_path)
    created = client.post(
        "/api/settings/mcp-presets/email/install",
        json={"values": {"EMAIL_USER": "a@qq.com", "EMAIL_PASS": "authcode123"}},
    )
    assert created.status_code == 201
    server = created.json()
    assert server["name"] == "email"
    assert {"EMAIL_PASS", "EMAIL_USER", "IMAP_HOST", "SMTP_HOST"} <= set(server["env_keys"])
    assert server["approval_mode"] == "always"
    assert "delete_message" not in server["allowed_tools"]
    assert "move_message" not in server["allowed_tools"]
    assert "save_attachment" not in server["allowed_tools"]
    assert "authcode123" not in created.text
    record = next(iter(repo.mcp_servers.values()))
    box = SecretBox(tmp_path / "settings.key")
    stored = repo.list_secrets(f"secret://mcp/{record.id}/")
    assert "authcode123" not in json.dumps(stored)
    env = {
        ref.rsplit("/", 1)[-1]: box.decrypt(ciphertext)
        for ref, ciphertext in stored.items()
        if not ref.endswith("/env")
    }
    if not env:
        env = json.loads(box.decrypt(stored[f"secret://mcp/{record.id}/env"]))
    assert env["IMAP_TLS_REJECT_UNAUTHORIZED"] == "true"
    assert env["SMTP_TLS_REJECT_UNAUTHORIZED"] == "true"
    assert env["IMAP_SECURE"] == env["SMTP_SECURE"] == "true"
    assert "MAIL_ALLOWED_ROOTS" not in env
    assert server["preset_id"] == "email"
    presets = {item["id"]: item for item in client.get("/api/settings/mcp-presets").json()}
    assert presets["email"]["installed_server_ids"] == [server["id"]]
    assert presets["obsidian"]["installed_server_ids"] == []

    duplicate = client.post(
        "/api/settings/mcp-presets/email/install",
        json={"values": {"EMAIL_USER": "a@qq.com", "EMAIL_PASS": "x"}},
    )
    assert duplicate.status_code == 400


def test_mcp_preset_install_obsidian_substitutes_vault(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    vault = tmp_path / "vault"
    vault.mkdir()
    server = client.post(
        "/api/settings/mcp-presets/obsidian/install",
        json={"name": "notes", "values": {"vault_path": str(vault)}},
    ).json()
    assert server["name"] == "notes"
    assert server["args"][-1] == str(vault)
    assert server["trust_readonly_annotations"] is True
    assert "move_file" not in server["allowed_tools"]


def test_mcp_preset_install_validation(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    missing = client.post(
        "/api/settings/mcp-presets/email/install",
        json={"values": {"EMAIL_USER": "a@qq.com"}},
    )
    assert missing.status_code == 400
    assert "授权码" in missing.text
    bad_dir = client.post(
        "/api/settings/mcp-presets/obsidian/install",
        json={"values": {"vault_path": str(tmp_path / "nope")}},
    )
    assert bad_dir.status_code == 400
    unknown = client.post("/api/settings/mcp-presets/nope/install", json={"values": {}})
    assert unknown.status_code == 400


def test_detect_obsidian_vaults(tmp_path: Path) -> None:
    from core.mcp_presets import detect_obsidian_vaults

    vault = tmp_path / "v"
    vault.mkdir()
    config = tmp_path / "obsidian.json"
    config.write_text(
        '{"vaults":{"a":{"path":"%s"},"b":{"path":"/no/such/dir"}}}' % vault,
        encoding="utf-8",
    )
    assert detect_obsidian_vaults([config, tmp_path / "missing.json"]) == [str(vault)]
    for malformed in ('[]', '{"vaults":[]}', '{"vaults":{"a":null}}', 'invalid json'):
        config.write_text(malformed, encoding="utf-8")
        assert detect_obsidian_vaults([config]) == []


def test_market_presets_cover_ops_categories() -> None:
    from core import mcp_presets

    presets = {item["id"]: item for item in mcp_presets.list_presets()}
    assert len(presets) == len(mcp_presets.MCP_PRESETS)
    assert {
        "oracle-oci",
        "oracle-sqlcl",
        "aliyun-oss",
        "tencent-cls",
        "aws-api",
        "azure",
        "kubernetes",
        "docker",
        "terraform",
        "argocd",
        "postgres",
        "mysql",
        "redis",
        "elasticsearch",
        "prometheus",
        "grafana",
        "pagerduty",
        "gitlab",
    } <= set(presets)
    for item in presets.values():
        assert item["category"]
        assert isinstance(item["runtime_available"], bool)
        assert isinstance(item["runtime_hint"], str)
        assert (not item["runtime_available"]) == bool(item["runtime_hint"])
    names = [item["name"] for item in mcp_presets.MCP_PRESETS]
    assert len(names) == len(set(names))
    assert all("env" not in item for item in presets.values())


def test_preset_optional_fields_are_skipped(tmp_path: Path, monkeypatch) -> None:
    from core import mcp_presets

    monkeypatch.setattr(mcp_presets, "docker_available", lambda: True)
    payload = mcp_presets.build_server_payload("terraform", {"TFE_TOKEN": ""})
    assert "TFE_TOKEN" not in payload["env"]
    payload = mcp_presets.build_server_payload("terraform", {"TFE_TOKEN": "t"})
    assert payload["env"]["TFE_TOKEN"] == "t"
    with pytest.raises(mcp_presets.McpPresetError):
        mcp_presets.build_server_payload("mysql", {})
    payload = mcp_presets.build_server_payload("aws-api", {})
    assert payload["env"]["AWS_REGION"] == "us-east-1"


def test_preset_install_blocked_when_runtime_missing(tmp_path: Path, monkeypatch) -> None:
    from core import mcp_presets

    monkeypatch.setattr(mcp_presets, "docker_available", lambda: False)
    client, _ = make_client(tmp_path)
    response = client.post(
        "/api/settings/mcp-presets/postgres/install",
        json={"values": {"DATABASE_URI": "postgresql://u:p@h/db"}},
    )
    assert response.status_code == 400
    assert "Docker" in response.text


def test_preset_readonly_whitelists(tmp_path: Path) -> None:
    from core import mcp_presets

    presets = {item["id"]: item for item in mcp_presets.MCP_PRESETS}
    assert presets["prometheus"]["trust_readonly_annotations"] is True
    assert set(presets["prometheus"]["allowed_tools"]) == {
        "health_check",
        "execute_query",
        "execute_range_query",
        "list_metrics",
        "get_metric_metadata",
        "get_targets",
    }
    assert "create_merge_request" not in presets["gitlab"]["allowed_tools"]
    assert "get_file_contents" in presets["gitlab"]["allowed_tools"]
    assert presets["kubernetes"]["env"]["ALLOW_ONLY_NON_DESTRUCTIVE_TOOLS"] == "true"
    assert presets["argocd"]["env"]["MCP_READ_ONLY"] == "true"
    assert presets["email"]["env"]["IMAP_TLS_REJECT_UNAUTHORIZED"] == "true"


def test_mcp_duplicate_copies_encrypted_env(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    created = client.post(
        "/api/settings/mcp-servers",
        json={
            "name": "oci-singapore",
            "command": "npx",
            "args": ["-y", "@oracle/mcp"],
            "env": {"OCI_PROFILE": "xinjiapo"},
            "timeout_seconds": 45,
        },
    ).json()
    duplicated = client.post(
        f"/api/settings/mcp-servers/{created['id']}/duplicate",
        json={"name": "oci-tokyo"},
    )
    assert duplicated.status_code == 201, duplicated.text
    copy = duplicated.json()
    assert copy["name"] == "oci-tokyo"
    assert copy["command"] == "npx"
    assert copy["args"] == ["-y", "@oracle/mcp"]
    assert copy["has_env"] is True
    assert copy["env_keys"] == ["OCI_PROFILE"]
    assert copy["timeout_seconds"] == 45
    assert copy["preset_id"] is None
    assert copy["workspace_id"] is None


def test_mcp_scope_filtering_helper() -> None:
    from types import SimpleNamespace

    from core.mcp_service import allowed_mcp_server_ids

    records = [
        SimpleNamespace(id="global", enabled=True, workspace_id=None),
        SimpleNamespace(id="w1", enabled=True, workspace_id="w1"),
        SimpleNamespace(id="w2", enabled=True, workspace_id="w2"),
        SimpleNamespace(id="off", enabled=False, workspace_id="w1"),
    ]
    assert allowed_mcp_server_ids(records, workspace_id="w1", selected_ids=None) == [
        "global",
        "w1",
    ]
    assert allowed_mcp_server_ids(
        records, workspace_id="w1", selected_ids=["w1", "w2", "global"]
    ) == ["global", "w1"]
    assert allowed_mcp_server_ids(records, workspace_id="w2", selected_ids=None) == [
        "global",
        "w2",
    ]
