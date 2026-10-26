from pathlib import Path

from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from ops_agent.connect_session import build_connect_spec
from core.secret_store import SecretBox
from ops_agent.settings_service import SettingsService


def make_client(tmp_path: Path, monkeypatch) -> tuple[TestClient, SettingsService]:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path / "data"))
    repo = FakeRepo()
    secret_box = SecretBox(tmp_path / "settings.key")
    app = create_app(repo=repo, secret_box=secret_box)
    return TestClient(app), SettingsService(repo, secret_box)


def test_direct_target_uses_system_ssh_and_writes_script(tmp_path: Path, monkeypatch) -> None:
    client, service = make_client(tmp_path, monkeypatch)
    target = client.post(
        "/api/settings/servers",
        json={
            "alias": "direct",
            "address": "10.0.0.10",
            "ssh_user": "ubuntu",
            "auth_method": "key",
            "identity_file": "/tmp/direct_key",
        },
    ).json()
    spec = build_connect_spec(service, target["id"])
    assert spec["mode"] == "system_ssh"
    assert spec["agent_managed"] is False
    assert "ssh" in spec["inner_command"]
    assert "ubuntu@10.0.0.10" in spec["inner_command"]
    assert "connection" in spec["command"]
    script_path = Path(spec["script_path"])
    assert script_path.exists()
    assert oct(script_path.stat().st_mode & 0o777) == "0o700"
    assert "ops_agent connect" not in spec["script"]


def test_link_chain_uses_generated_ssh_config(tmp_path: Path, monkeypatch) -> None:
    client, service = make_client(tmp_path, monkeypatch)
    node = client.post(
        "/api/settings/access-nodes",
        json={
            "name": "jump",
            "kind": "jump",
            "address": "10.0.0.1",
            "ssh_user": "jumper",
            "auth_method": "agent",
        },
    ).json()
    target = client.post(
        "/api/settings/servers",
        json={
            "alias": "target",
            "address": "10.0.0.2",
            "ssh_user": "root",
            "auth_method": "agent",
        },
    ).json()
    link = client.post(
        "/api/settings/connections",
        json={"name": "chain", "target_id": target["id"], "node_ids": [node["id"]]},
    )
    assert link.status_code == 201, link.text
    spec = build_connect_spec(service, target["id"])
    assert spec["mode"] == "system_ssh"
    assert "-F" in spec["inner_command"]
    config_path = next((tmp_path / "data" / "connections").glob("ssh-*.conf"))
    config = config_path.read_text()
    assert "Host ops-agent-target" in config
    assert "ProxyJump ops-agent-jump-0" in config
    assert "10.0.0.2" in config


def test_password_target_is_agent_hosted_and_does_not_leak_secret(
    tmp_path: Path, monkeypatch
) -> None:
    client, service = make_client(tmp_path, monkeypatch)
    target = client.post(
        "/api/settings/servers",
        json={
            "alias": "password",
            "address": "10.0.0.3",
            "ssh_user": "root",
            "auth_method": "password",
            "password": "not-for-script",
        },
    ).json()
    spec = build_connect_spec(service, target["id"])
    assert spec["mode"] == "agent_hosted"
    assert spec["agent_managed"] is True
    assert "--target-id" in spec["inner_command"]
    assert "not-for-script" not in spec["script"]
    assert "not-for-script" not in spec["command"]
    assert "not-for-script" not in spec["inner_command"]

    response = client.post(
        f"/api/settings/servers/{target['id']}/connect", json={"launch": False}
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["launched"] is False
    assert payload["mode"] == "agent_hosted"
    assert "securecrt_native" in payload["capabilities"]
