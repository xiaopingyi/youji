from pathlib import Path

from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from ops_agent.config import Settings
from core.secret_store import SecretBox
from ops_agent.settings_service import SettingsService
from ops_agent.tools import build_registry, validate_arguments


def make_client(tmp_path: Path) -> tuple[TestClient, FakeRepo, SettingsService]:
    repo = FakeRepo()
    secret_box = SecretBox(tmp_path / "settings.key")
    app = create_app(repo=repo, secret_box=secret_box)
    return TestClient(app), repo, SettingsService(repo, secret_box)


def provider_payload(**overrides):
    payload = {
        "name": "内网模型",
        "base_url": "http://10.0.0.1:10001/v1",
        "api_key": "super-secret",
        "model": "Qwen3.8-27B",
        "reasoning_effort": "low",
        "embedding_base_url": "https://embed.example/v1",
        "embedding_api_key": "embed-secret",
        "embedding_model": "embedding-1",
        "is_default": True,
        "enabled": True,
    }
    payload.update(overrides)
    return payload


def test_provider_crud_masks_secret_and_moves_default(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    created = client.post("/api/settings/model-providers", json=provider_payload())
    assert created.status_code == 201
    first = created.json()
    assert first["has_api_key"] is True
    assert first["has_embedding_api_key"] is True
    assert "super-secret" not in created.text
    assert first["is_default"] is True

    second = client.post(
        "/api/settings/model-providers",
        json=provider_payload(name="备用模型", model="backup", is_default=True),
    ).json()
    providers = client.get("/api/settings/model-providers").json()
    assert sum(1 for item in providers if item["is_default"]) == 1
    assert next(item for item in providers if item["id"] == second["id"])["is_default"]

    updated = client.put(
        f"/api/settings/model-providers/{first['id']}", json={"model": "updated-model"}
    ).json()
    assert updated["model"] == "updated-model"
    assert updated["has_api_key"] is True

    disabled = client.put(
        f"/api/settings/model-providers/{second['id']}",
        json={"enabled": False, "is_default": True},
    )
    assert disabled.status_code == 200
    providers = client.get("/api/settings/model-providers").json()
    assert next(item for item in providers if item["id"] == first["id"])["is_default"]

    assert client.delete(f"/api/settings/model-providers/{second['id']}").status_code == 200
    providers = client.get("/api/settings/model-providers").json()
    assert len(providers) == 1
    assert providers[0]["is_default"] is True


def test_provider_context_window_and_ref_retention(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    created = client.post(
        "/api/settings/model-providers",
        json=provider_payload(context_window=32000, max_output_tokens=2048),
    ).json()
    assert created["context_window"] == 32000
    assert created["max_output_tokens"] == 2048

    updated = client.put(
        f"/api/settings/model-providers/{created['id']}",
        json={"context_window": 64000, "max_output_tokens": 4096},
    ).json()
    assert updated["context_window"] == 64000
    assert updated["max_output_tokens"] == 4096

    invalid = client.put(
        f"/api/settings/model-providers/{created['id']}",
        json={"context_window": 2000, "max_output_tokens": 4096},
    )
    assert invalid.status_code in (400, 422)

    saved = client.put(
        "/api/settings/defaults",
        json={"context_ref_retention_days": 7},
    ).json()
    assert saved["context_ref_retention_days"] == 7
    assert client.get("/api/settings/defaults").json()["context_ref_retention_days"] == 7


def test_defaults_update_and_status(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    provider = client.post("/api/settings/model-providers", json=provider_payload()).json()

    status = client.get("/api/settings/status").json()
    assert status["model_configured"] is True
    assert status["server_count"] == 0
    assert status["needs_setup"] is True

    saved = client.put(
        "/api/settings/defaults",
        json={
            "default_provider_id": provider["id"],
            "default_max_iterations": 5,
            "default_knowledge_scope": "restricted",
            "default_system_prompt": "你是运维助手",
            "approval_ttl_minutes": 45,
            "context_max_tokens": 6000,
        },
    ).json()
    assert saved["default_max_iterations"] == 5
    assert saved["default_knowledge_scope"] == "restricted"
    assert saved["approval_ttl_minutes"] == 45
    assert saved["context_max_tokens"] == 6000
    assert saved["default_provider_id"] == provider["id"]

    fetched = client.get("/api/settings/defaults").json()
    assert fetched["default_system_prompt"] == "你是运维助手"


def test_defaults_allow_context_budget_up_to_two_million(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)

    saved = client.put(
        "/api/settings/defaults",
        json={"context_max_tokens": 1_000_000},
    ).json()
    assert saved["context_max_tokens"] == 1_000_000

    rejected = client.put(
        "/api/settings/defaults",
        json={"context_max_tokens": 2_000_001},
    )
    assert rejected.status_code == 422


def test_defaults_allow_up_to_one_hundred_iterations(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)

    saved = client.put(
        "/api/settings/defaults",
        json={"default_max_iterations": 100},
    ).json()
    assert saved["default_max_iterations"] == 100

    rejected = client.put(
        "/api/settings/defaults",
        json={"default_max_iterations": 101},
    )
    assert rejected.status_code == 422


def test_server_auth_methods_and_required_fields(tmp_path: Path) -> None:
    client, repo, service = make_client(tmp_path)

    missing = client.post(
        "/api/settings/servers",
        json={"alias": "key-only", "auth_method": "key"},
    )
    assert missing.status_code == 400
    assert "地址" in missing.json()["detail"]

    no_user = client.post(
        "/api/settings/servers",
        json={
            "alias": "key-only",
            "auth_method": "key",
            "address": "10.0.0.8",
            "identity_file": "~/.ssh/id_ed25519",
        },
    )
    assert no_user.status_code == 400
    assert "SSH 用户" in no_user.json()["detail"]

    no_key = client.post(
        "/api/settings/servers",
        json={
            "alias": "key-only",
            "auth_method": "key",
            "address": "10.0.0.8",
            "ssh_user": "ops",
        },
    )
    assert no_key.status_code == 400
    assert "私钥" in no_key.json()["detail"]

    key_created = client.post(
        "/api/settings/servers",
        json={
            "alias": "key-only",
            "auth_method": "key",
            "address": "10.0.0.8",
            "ssh_user": "ops",
            "identity_file": "~/.ssh/id_ed25519",
        },
    )
    assert key_created.status_code == 201
    key_target = key_created.json()
    assert key_target["auth_method"] == "key"
    assert key_target["identity_file"].endswith("/.ssh/id_ed25519")
    assert key_target["has_password"] is False

    missing_password = client.post(
        "/api/settings/servers",
        json={
            "alias": "password-only",
            "auth_method": "password",
            "address": "10.0.0.9",
            "ssh_user": "root",
        },
    )
    assert missing_password.status_code == 400
    assert "密码" in missing_password.json()["detail"]

    password_created = client.post(
        "/api/settings/servers",
        json={
            "alias": "password-only",
            "auth_method": "password",
            "address": "10.0.0.9",
            "ssh_user": "root",
            "password": "p@ss word",
        },
    )
    assert password_created.status_code == 201
    password_target = password_created.json()
    assert password_target["auth_method"] == "password"
    assert password_target["has_password"] is True
    assert "p@ss word" not in password_created.text
    assert "password_ciphertext" not in password_created.text
    record = repo.server_targets[password_target["id"]]
    assert record.password_ciphertext != "p@ss word"
    assert service._to_server_target(record).password == "p@ss word"
    assert "p@ss word" not in client.get("/api/settings/servers").text

    kept = client.put(
        f"/api/settings/servers/{password_target['id']}",
        json={"name": "密码主机", "password": None},
    ).json()
    assert kept["has_password"] is True

    agent = client.put(
        f"/api/settings/servers/{password_target['id']}",
        json={"auth_method": "agent"},
    ).json()
    assert agent["auth_method"] == "agent"
    assert agent["has_password"] is False
    assert agent["identity_file"] is None
    agent_created = client.post(
        "/api/settings/servers",
        json={"alias": "agent-only", "auth_method": "agent"},
    )
    assert agent_created.status_code == 201
    assert agent_created.json()["auth_method"] == "agent"


def test_server_compat_settings_and_downstream_password(tmp_path: Path) -> None:
    client, repo, service = make_client(tmp_path)
    created = client.post(
        "/api/settings/servers",
        json={
            "alias": "bastion",
            "address": "10.0.0.1",
            "ssh_user": "ops",
            "auth_method": "password",
            "password": "bastion-pass",
            "compat_mode": "tssh",
            "compat_post_steps": (
                "退出 => 1\n账户: => {resource_user}\n密码: => {resource_password}"
            ),
            "compat_user": "resource-user",
            "compat_password": "resource-pass",
        },
    )
    assert created.status_code == 201
    body = created.json()
    assert body["compat_mode"] == "tssh"
    assert body["compat_user"] == "resource-user"
    assert body["has_compat_password"] is True
    assert "resource-pass" not in created.text
    assert "bastion-pass" not in created.text

    record = repo.server_targets[body["id"]]
    assert service._to_server_target(record).compat_password == "resource-pass"
    assert service._to_server_target(record).compat_post_steps == (
        ("退出", "1"),
        ("账户:", "{resource_user}"),
        ("密码:", "{resource_password}"),
    )

    kept = client.put(
        f"/api/settings/servers/{body['id']}",
        json={"compat_user": "other-user"},
    ).json()
    assert kept["has_compat_password"] is True

    invalid = client.put(
        f"/api/settings/servers/{body['id']}",
        json={"compat_post_steps": "缺少分隔符"},
    )
    assert invalid.status_code == 400
    assert "=>" in invalid.json()["detail"]


def test_access_node_and_connection_link_resolution(tmp_path: Path) -> None:
    client, repo, service = make_client(tmp_path)
    target = client.post(
        "/api/settings/servers",
        json={
            "alias": "hlw-228-5",
            "group_name": "HW 253",
            "address": "192.168.228.5",
            "ssh_user": "root",
            "auth_method": "password",
            "password": "target-pass",
        },
    ).json()
    assert target["group_name"] == "HW 253"
    jump = client.post(
        "/api/settings/access-nodes",
        json={
            "name": "jump-190",
            "kind": "jump",
            "group_name": "公司内网",
            "address": "10.36.16.190",
            "ssh_user": "me",
            "auth_method": "password",
            "password": "jump-pass",
        },
    ).json()
    otp = client.post(
        "/api/settings/otp-credentials",
        json={"name": "bastion-otp", "secret": "JBSWY3DPEHPK3PXP"},
    ).json()
    bastion = client.post(
        "/api/settings/access-nodes",
        json={
            "name": "hw-253-bastion",
            "kind": "bastion",
            "group_name": "HW 253",
            "address": "172.16.253.99",
            "ssh_user": "ops",
            "ssh_port": 2222,
            "auth_method": "password",
            "password": "bastion-pass",
            "otp_credential_id": otp["id"],
            "flow": {"mfa_pattern": "OTP", "mfa_choice": "1"},
        },
    ).json()
    assert bastion["has_password"] is True
    assert bastion["flow"]["mfa_pattern"] == "OTP"
    assert bastion["group_name"] == "HW 253"
    assert "bastion-pass" not in client.get("/api/settings/access-nodes").text

    link = client.post(
        "/api/settings/connections",
        json={
            "name": "hw-253 标准链路",
            "group_name": "HW 253",
            "target_id": target["id"],
            "node_ids": [jump["id"], bastion["id"]],
            "resource_strategy": "match",
            "resource_value": "192.168.228.5",
            "resource_pattern": "退出",
            "expected_address": "192.168.228.5",
        },
    )
    assert link.status_code == 201
    link_data = link.json()
    assert link_data["is_default"] is True
    assert link_data["group_name"] == "HW 253"
    assert link_data["nodes"][0]["kind"] == "jump"
    assert link_data["nodes"][1]["kind"] == "bastion"
    assert "target-pass" not in link.text

    resolved = service._resolved_targets()
    resolved_target = next(
        target_obj for record, target_obj in resolved if record.id == target["id"]
    )
    assert resolved_target.compat_mode == "tssh"
    assert resolved_target.address == "172.16.253.99"
    assert resolved_target.ssh_user == "ops"
    assert resolved_target.password == "bastion-pass"
    assert [node.alias for node in resolved_target.jump_chain] == ["jump-190"]
    assert resolved_target.compat_user == "root"
    assert resolved_target.compat_password == "target-pass"
    assert resolved_target.compat_post_steps == (
        ("退出", "192.168.228.5"),
        ("账户:", "{resource_user}"),
        ("密码:", "{resource_password}"),
    )
    assert resolved_target.compat_resource_strategy == "match"
    assert resolved_target.compat_expected_address == "192.168.228.5"
    assert resolved_target.connection is not None
    assert resolved_target.connection.name == "hw-253 标准链路"

    listed = client.get("/api/settings/servers").json()
    target_info = next(item for item in listed if item["id"] == target["id"])
    assert target_info["default_connection"]["name"] == "hw-253 标准链路"
    assert target_info["legacy_connection"] is False

    blocked = client.put(
        f"/api/settings/servers/{target['id']}", json={"auth_method": "agent"}
    )
    assert blocked.status_code == 400
    assert "连接链路" in blocked.json()["detail"]

    in_use = client.delete(f"/api/settings/access-nodes/{jump['id']}")
    assert in_use.status_code == 400
    assert "链路" in in_use.json()["detail"]

    bad_order = client.post(
        "/api/settings/connections",
        json={
            "name": "bad-order",
            "target_id": target["id"],
            "node_ids": [bastion["id"], jump["id"]],
            "resource_value": "192.168.228.5",
        },
    )
    assert bad_order.status_code == 400
    assert "最后一级" in bad_order.json()["detail"]

    assert client.delete(f"/api/settings/connections/{link_data['id']}").status_code == 200
    assert client.delete(f"/api/settings/access-nodes/{jump['id']}").status_code == 200
    assert client.delete(f"/api/settings/access-nodes/{bastion['id']}").status_code == 200
    assert client.delete(f"/api/settings/servers/{target['id']}").status_code == 200


def test_connection_group_management(tmp_path: Path) -> None:
    client, repo, _ = make_client(tmp_path)
    target = client.post(
        "/api/settings/servers",
        json={
            "alias": "group-target",
            "group_name": "医养护",
            "address": "192.168.228.5",
            "ssh_user": "root",
            "auth_method": "password",
            "password": "target-pass",
        },
    ).json()
    node = client.post(
        "/api/settings/access-nodes",
        json={
            "name": "group-bastion",
            "kind": "bastion",
            "group_name": "医养护",
            "address": "172.16.253.99",
            "ssh_user": "ops",
            "auth_method": "password",
            "password": "bastion-pass",
        },
    ).json()
    otp = client.post(
        "/api/settings/otp-credentials",
        json={
            "name": "group-otp",
            "group_name": "医养护",
            "secret": "JBSWY3DPEHPK3PXP",
        },
    ).json()
    link = client.post(
        "/api/settings/connections",
        json={
            "name": "group-link",
            "group_name": "医养护",
            "target_id": target["id"],
            "node_ids": [node["id"]],
            "resource_value": "192.168.228.5",
            "expected_address": "192.168.228.5",
        },
    ).json()

    groups = client.get("/api/settings/connection-groups").json()
    assert groups == [
        {
            "name": "医养护",
            "servers": 1,
            "nodes": 1,
            "links": 1,
            "otp": 1,
            "total": 4,
        }
    ]

    renamed = client.post(
        "/api/settings/connection-groups/rename",
        json={"from_name": "医养护", "to_name": "医养护生产"},
    )
    assert renamed.status_code == 200
    assert renamed.json()["updated"] == 4
    assert [item["name"] for item in renamed.json()["groups"]] == ["医养护生产"]
    assert repo.server_targets[target["id"]].group_name == "医养护生产"
    assert repo.access_nodes[node["id"]].group_name == "医养护生产"
    assert repo.connection_links[link["id"]].group_name == "医养护生产"
    assert repo.otp_credentials[otp["id"]].group_name == "医养护生产"

    deleted = client.post(
        "/api/settings/connection-groups/delete",
        json={"name": "医养护生产"},
    )
    assert deleted.status_code == 200
    assert deleted.json()["updated"] == 4
    assert deleted.json()["groups"] == []
    assert repo.server_targets[target["id"]].group_name is None
    assert repo.access_nodes[node["id"]].group_name is None
    assert repo.connection_links[link["id"]].group_name is None
    assert repo.otp_credentials[otp["id"]].group_name is None

    missing = client.post(
        "/api/settings/connection-groups/delete",
        json={"name": "不存在"},
    )
    assert missing.status_code == 400


def test_connection_rejects_missing_downstream_credentials(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    target = client.post(
        "/api/settings/servers",
        json={
            "alias": "no-pass",
            "address": "10.0.0.9",
            "ssh_user": "root",
            "auth_method": "agent",
        },
    ).json()
    bastion = client.post(
        "/api/settings/access-nodes",
        json={
            "name": "bastion-only",
            "kind": "bastion",
            "address": "10.0.0.8",
            "ssh_user": "ops",
            "auth_method": "password",
            "password": "bastion-pass",
        },
    ).json()
    response = client.post(
        "/api/settings/connections",
        json={
            "name": "missing-target-password",
            "target_id": target["id"],
            "node_ids": [bastion["id"]],
            "resource_value": "10.0.0.9",
        },
    )
    assert response.status_code == 400
    assert "目标密码" in response.json()["detail"]


def test_server_crud_and_duplicate_alias(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    payload = {
        "alias": "xinjiapo",
        "name": "新加坡节点",
        "address": "140.245.55.195",
        "ssh_user": "root",
        "ssh_port": 2222,
        "restartable_services": ["nginx.service", "ops-agent-demo.service"],
        "enabled": True,
    }
    created = client.post("/api/settings/servers", json=payload)
    assert created.status_code == 201
    target = created.json()
    assert target["restartable_services"] == ["nginx.service", "ops-agent-demo.service"]

    duplicate = client.post("/api/settings/servers", json=payload)
    assert duplicate.status_code == 400

    updated = client.put(
        f"/api/settings/servers/{target['id']}",
        json={"ssh_port": 22, "restartable_services": ["nginx.service"]},
    ).json()
    assert updated["ssh_port"] == 22
    assert updated["restartable_services"] == ["nginx.service"]

    assert client.delete(f"/api/settings/servers/{target['id']}").status_code == 200
    assert client.get("/api/settings/servers").json() == []


def test_runtime_resolution_uses_defaults_and_per_host_services(tmp_path: Path) -> None:
    repo = FakeRepo()
    secret_box = SecretBox(tmp_path / "settings.key")
    service = SettingsService(repo, secret_box)
    provider = service.create_provider(provider_payload())
    server = service.create_server(
        {
            "alias": "xinjiapo",
            "name": "新加坡节点",
            "restartable_services": ["nginx.service"],
            "enabled": True,
        }
    )
    service.update_defaults(
        {
            "default_provider_id": provider["id"],
            "default_max_iterations": 4,
            "default_knowledge_scope": "restricted",
            "default_system_prompt": "默认提示词",
            "approval_ttl_minutes": 12,
            "context_max_tokens": 6000,
        }
    )

    runtime = service.resolve_runtime_settings(
        Settings(base_url="https://fallback/v1", api_key="fallback-key", model="fallback")
    )
    assert runtime.base_url == "http://10.0.0.1:10001/v1"
    assert runtime.model == "Qwen3.8-27B"
    assert runtime.api_key == "super-secret"
    assert runtime.embedding_model == "embedding-1"
    assert runtime.default_max_iterations == 4
    assert runtime.default_system_prompt == "默认提示词"
    assert runtime.approval_ttl_minutes == 12
    assert runtime.context_max_tokens == 6000
    assert runtime.target_hosts == ("xinjiapo",)
    assert runtime.server_targets[0].restartable_services == ("nginx.service",)

    registry = build_registry()
    allowed = validate_arguments(
        registry["restart_service"], {"host": "xinjiapo", "service": "nginx.service"}, runtime
    )
    denied = validate_arguments(
        registry["restart_service"],
        {"host": "xinjiapo", "service": "ops-agent-demo.service"},
        runtime,
    )
    assert allowed == []
    assert any("不在可重启列表" in item for item in denied)

    status = service.get_status()
    assert status["needs_setup"] is False
    assert status["server_count"] == 1

    service.delete_server(server["id"])
    assert service.get_status()["needs_setup"] is True


def test_status_reports_local_storage_facts(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("OPS_AGENT_DATABASE_URL", raising=False)
    service = SettingsService(FakeRepo(), SecretBox(tmp_path / "settings.key"))

    status = service.get_status()
    assert status["version"]
    assert status["data_dir"] == str(tmp_path)
    assert status["database_path"] == str(tmp_path / "ops-agent.db")
    assert status["database_size_bytes"] is None

    (tmp_path / "ops-agent.db").write_bytes(b"x" * 32)
    (tmp_path / "ops-agent.db-wal").write_bytes(b"y" * 8)
    assert service.get_status()["database_size_bytes"] == 40


def test_seed_from_env_allows_missing_reasoning_effort(tmp_path: Path) -> None:
    repo = FakeRepo()
    service = SettingsService(repo, SecretBox(tmp_path / "settings.key"))
    created = service.seed_from_env(
        Settings(
            base_url="http://10.0.0.1:10001/v1",
            api_key="key",
            model="model-1",
            target_hosts=("xinjiapo",),
        )
    )
    assert created["providers"] == 1
    provider = repo.list_model_providers()[0]
    assert provider.reasoning_effort is None
    assert provider.is_default is True


def test_validation_rejects_bad_values(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    assert (
        client.post(
            "/api/settings/model-providers",
            json=provider_payload(base_url="ftp://bad"),
        ).status_code
        == 400
    )
    assert (
        client.post(
            "/api/settings/servers",
            json={"alias": "bad alias", "restartable_services": []},
        ).status_code
        == 400
    )
    assert (
        client.post(
            "/api/settings/servers",
            json={"alias": "ok", "restartable_services": ["bad service"]},
        ).status_code
        == 400
    )


def test_resolve_runtime_settings_uses_selected_provider(tmp_path: Path) -> None:
    from types import SimpleNamespace

    import pytest

    from ops_agent.settings_service import ConfigurationError

    repo = FakeRepo()
    service = SettingsService(repo, SecretBox(tmp_path / "settings.key"))
    first = service.create_provider(provider_payload())
    second = service.create_provider(
        provider_payload(name="备用模型", model="Qwen3.5-9B", is_default=False)
    )
    repo.app_settings = SimpleNamespace(
        default_knowledge_scope="public",
        default_max_iterations=8,
        default_system_prompt=None,
        approval_ttl_minutes=30,
        context_max_tokens=12000,
    )
    base = Settings(base_url="http://base/v1", api_key="base-key", model="base-model")

    resolved = service.resolve_runtime_settings(base, provider_id=second["id"])
    assert resolved.model == "Qwen3.5-9B"
    assert resolved.base_url == "http://10.0.0.1:10001/v1"
    assert resolved.api_key == "super-secret"

    defaulted = service.resolve_runtime_settings(base)
    assert defaulted.model == "Qwen3.8-27B"
    assert first["id"] != second["id"]

    with pytest.raises(ConfigurationError):
        service.resolve_runtime_settings(base, provider_id="missing")


def test_session_model_and_permission_can_be_changed(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    provider = client.post(
        "/api/settings/model-providers", json=provider_payload()
    ).json()

    assert client.get("/api/models").json()[0]["model"] == "Qwen3.8-27B"

    created = client.post(
        "/api/sessions",
        json={
            "title": "模型选择",
            "model_provider_id": provider["id"],
            "permission_mode": "always_ask",
        },
    ).json()
    assert created["model_provider_id"] == provider["id"]
    assert created["permission_mode"] == "always_ask"

    updated = client.patch(
        f"/api/sessions/{created['id']}",
        json={"model_provider_id": None, "permission_mode": "full"},
    ).json()
    assert updated["model_provider_id"] is None
    assert updated["permission_mode"] == "full"

    listed = client.get("/api/sessions").json()
    assert listed[0]["permission_mode"] == "full"


def test_run_budget_and_model_prices(tmp_path: Path) -> None:
    client, _, _ = make_client(tmp_path)
    provider = client.post(
        "/api/settings/model-providers",
        json=provider_payload(
            input_price_per_million=1.25,
            output_price_per_million=3.5,
        ),
    ).json()
    assert provider["input_price_per_million"] == 1.25
    assert provider["output_price_per_million"] == 3.5

    saved = client.put(
        "/api/settings/defaults",
        json={
            "run_max_total_tokens": 50000,
            "run_max_active_seconds": 300,
            "run_max_tool_calls": 15,
            "run_max_cost_usd": 2.5,
        },
    ).json()
    assert saved["run_max_total_tokens"] == 50000
    assert saved["run_max_active_seconds"] == 300
    assert saved["run_max_tool_calls"] == 15
    assert saved["run_max_cost_usd"] == 2.5

    unlimited = client.put(
        "/api/settings/defaults",
        json={"run_max_total_tokens": 0},
    )
    assert unlimited.status_code == 200
    assert unlimited.json()["run_max_total_tokens"] == 0
    assert client.get("/api/settings/defaults").json()["run_max_total_tokens"] == 0

    invalid = client.put(
        "/api/settings/defaults",
        json={"run_max_total_tokens": 10},
    )
    assert invalid.status_code in (400, 422)


def test_detect_model_capabilities_reads_models_metadata(monkeypatch) -> None:
    from core import model_metadata

    class Response:
        status_code = 200

        def json(self):
            return {
                "data": [
                    {
                        "id": "Qwen3.8-27B",
                        "object": "model",
                        "max_model_len": 81920,
                    }
                ]
            }

    monkeypatch.setattr(
        model_metadata.httpx, "get", lambda *args, **kwargs: Response()
    )

    capabilities = model_metadata.detect_model_capabilities(
        base_url="http://10.0.0.1:10001/v1",
        api_key="secret",
        model="Qwen3.8-27B",
    )

    assert capabilities["context_window"] == 81920
    assert capabilities["max_output_tokens"] == 8192
    assert capabilities["source"] == "detected"


def test_detect_endpoint_applies_model_window(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(
        "ops_agent.settings.service.detect_model_capabilities",
        lambda **kwargs: {
            "context_window": 81920,
            "max_output_tokens": 8192,
            "source": "detected",
            "model_id": kwargs["model"],
        },
    )
    client, _, _ = make_client(tmp_path)
    created = client.post("/api/settings/model-providers", json=provider_payload()).json()
    assert created["context_source"] == "fallback"

    detected = client.post(
        f"/api/settings/model-providers/{created['id']}/detect"
    )
    assert detected.status_code == 200
    payload = detected.json()
    assert payload["context_window"] == 81920
    assert payload["max_output_tokens"] == 8192
    assert payload["context_source"] == "detected"


def test_context_budget_is_capped_by_detected_window(tmp_path: Path) -> None:
    client, repo, service = make_client(tmp_path)
    provider = client.post(
        "/api/settings/model-providers",
        json=provider_payload(
            context_window=64000,
            max_output_tokens=4096,
            context_budget_tokens=32000,
        ),
    ).json()
    assert provider["context_budget_tokens"] == 32000
    assert provider["context_source"] == "manual"

    applied = client.put(
        f"/api/settings/model-providers/{provider['id']}",
        json={"context_budget_tokens": 50000},
    )
    assert applied.status_code == 200
    assert applied.json()["context_budget_tokens"] == 50000

    too_large = client.put(
        f"/api/settings/model-providers/{provider['id']}",
        json={"context_budget_tokens": 65000},
    )
    assert too_large.status_code == 400

    service.update_defaults(
        {
            "default_provider_id": provider["id"],
            "context_max_tokens": 12000,
        }
    )
    runtime = service.resolve_runtime_settings(
        Settings(base_url="https://fallback/v1", api_key="k", model="fallback")
    )
    assert runtime.context_max_tokens == 50000
    assert runtime.model_context_window == 64000


def test_ssh_config_import_dedupes_and_skips_existing(tmp_path: Path, monkeypatch) -> None:
    from types import SimpleNamespace
    from ops_agent.ssh_config import SshConfigHost, SshConfigError

    client, _, service = make_client(tmp_path)
    existing = client.post(
        "/api/settings/servers",
        json={
            "alias": "alpha",
            "address": "1.2.3.4",
            "ssh_user": "root",
            "auth_method": "agent",
        },
    ).json()
    hosts = [
        SshConfigHost("alpha", "1.2.3.4", "root", 22),
        SshConfigHost("beta", "1.2.3.4", "root", 22),
        SshConfigHost("gamma", "5.6.7.8", "ubuntu", 2200, "/home/u/.ssh/gamma"),
        SshConfigHost("delta", "5.6.7.8", "ubuntu", 2200, "/home/u/.ssh/gamma"),
    ]
    monkeypatch.setattr(
        "ops_agent.settings.servers.list_hosts", lambda: (hosts, None)
    )
    monkeypatch.setattr(
        "ops_agent.settings.servers.resolve_alias",
        lambda alias: (_ for _ in ()).throw(SshConfigError("missing")),
    )

    listed = client.get("/api/settings/ssh-config/hosts").json()
    by_alias = {item["alias"]: item for item in listed["hosts"]}
    assert by_alias["alpha"]["already_imported"] is True
    assert by_alias["beta"]["duplicate_of"] == "alpha"
    assert by_alias["gamma"]["duplicate_of"] is None
    assert by_alias["delta"]["duplicate_of"] == "gamma"

    imported = client.post(
        "/api/settings/ssh-config/import",
        json={"aliases": ["gamma", "delta", "alpha"], "group_name": "云端"},
    )
    assert imported.status_code == 201
    payload = imported.json()
    assert [item["alias"] for item in payload["created"]] == ["gamma"]
    assert {item["alias"] for item in payload["skipped"]} == {"delta", "alpha"}
    created = payload["created"][0]
    assert created["address"] is None
    assert created["resolved_ssh"] is None
    assert created["group_name"] == "云端"

    servers = client.get("/api/settings/servers").json()
    assert any(item["alias"] == "gamma" and item["last_test_ok"] is None for item in servers)
    assert service.list_ssh_config_hosts()["hosts"][1]["duplicate_of"] == "alpha"


def test_server_health_is_persisted_and_batch_tested(tmp_path: Path, monkeypatch) -> None:

    client, repo, _ = make_client(tmp_path)
    first = client.post(
        "/api/settings/servers",
        json={"alias": "first", "address": "10.0.0.1", "ssh_user": "root", "auth_method": "agent"},
    ).json()
    second = client.post(
        "/api/settings/servers",
        json={"alias": "second", "address": "10.0.0.2", "ssh_user": "root", "auth_method": "agent"},
    ).json()

    def fake_test(target):
        if target.alias == "second":
            raise RuntimeError("无法连接")
        return {"ok": True, "output": "ok", "steps": []}

    monkeypatch.setattr("ops_agent.settings.servers.test_target", fake_test)
    result = client.post(f"/api/settings/servers/{first['id']}/test").json()
    assert result["ok"] is True
    record = repo.get_server_target(first["id"])
    assert record.last_test_ok is True
    assert record.last_tested_at is not None
    assert record.last_test_error is None

    batch = client.post("/api/settings/servers/test-all").json()
    assert batch["ok"] == 1
    assert batch["failed"] == 1
    failed_record = repo.get_server_target(second["id"])
    assert failed_record.last_test_ok is False
    assert "无法连接" in failed_record.last_test_error

    listed = {item["alias"]: item for item in client.get("/api/settings/servers").json()}
    assert listed["first"]["last_test_ok"] is True
    assert listed["second"]["last_test_ok"] is False
    assert "无法连接" in listed["second"]["last_test_error"]


def test_alias_target_and_access_node_are_resolved_at_runtime(
    tmp_path: Path, monkeypatch
) -> None:
    from types import SimpleNamespace
    from ops_agent.ssh_config import SshConfigError

    def fake_resolve(alias):
        if alias == "alias-target":
            return SimpleNamespace(
                alias=alias,
                hostname="10.9.9.9",
                user="ubuntu",
                port=22,
                identity_file="/tmp/target_key",
                proxy_jump=None,
                proxy_command=None,
            )
        if alias == "jump-alias":
            return SimpleNamespace(
                alias=alias,
                hostname="10.9.9.8",
                user="jumper",
                port=2200,
                identity_file=None,
                proxy_jump=None,
                proxy_command=None,
            )
        raise SshConfigError("missing")

    monkeypatch.setattr("ops_agent.settings.servers.resolve_alias", fake_resolve)
    monkeypatch.setattr("ops_agent.settings.connections.resolve_alias", fake_resolve)
    client, repo, service = make_client(tmp_path)
    target = client.post(
        "/api/settings/servers",
        json={"alias": "alias-target", "auth_method": "agent"},
    ).json()
    assert target["resolved_ssh"]["hostname"] == "10.9.9.9"

    node = client.post(
        "/api/settings/access-nodes",
        json={"name": "alias-jump", "kind": "jump", "config_alias": "jump-alias"},
    )
    assert node.status_code == 201
    node_data = node.json()
    assert node_data["config_alias"] == "jump-alias"
    assert node_data["address"] is None

    link = client.post(
        "/api/settings/connections",
        json={
            "name": "alias-link",
            "target_id": target["id"],
            "node_ids": [node_data["id"]],
        },
    )
    assert link.status_code == 201, link.text

    resolved = service._resolved_targets()
    target_runtime = next(item for _, item in resolved if item.alias == "alias-target")
    assert target_runtime.address == "10.9.9.9"
    assert target_runtime.ssh_user == "ubuntu"
    assert target_runtime.identity_file == "/tmp/target_key"
    assert len(target_runtime.jump_chain) == 1
    jump = target_runtime.jump_chain[0]
    assert jump.address == "10.9.9.8"
    assert jump.ssh_user == "jumper"
    assert jump.ssh_port == 2200


def test_interaction_profile_is_reusable_and_expands_variables(tmp_path: Path) -> None:
    client, _, service = make_client(tmp_path)
    profile = client.post(
        "/api/settings/interaction-profiles",
        json={
            "name": "菜单网关",
            "steps": (
                "选择设备 => 0\n"
                "{device_ip} => {device_index}\n"
                "SSH22 => 0\n"
                "1. root => 1\n"
                "确认连接 => {enter}"
            ),
            "timeout_seconds": 12,
        },
    )
    assert profile.status_code == 201, profile.text
    profile_id = profile.json()["id"]

    created = client.post(
        "/api/settings/servers",
        json={
            "alias": "menu-a",
            "auth_method": "agent",
            "compat_mode": "native_tssh",
            "config_alias": "canlian",
            "interaction_profile_id": profile_id,
            "interaction_vars": {
                "device_ip": "10.0.0.1",
                "device_index": "0",
            },
        },
    )
    assert created.status_code == 201, created.text
    data = created.json()
    assert data["interaction_profile_name"] == "菜单网关"
    target = service.resolve_target_runtime(data["id"])
    assert target.compat_post_steps == (
        ("选择设备", "0"),
        ("10.0.0.1", "0"),
        ("SSH22", "0"),
        ("1. root", "1"),
        ("确认连接", "{enter}"),
    )

    missing = client.post(
        "/api/settings/servers",
        json={
            "alias": "menu-b",
            "auth_method": "agent",
            "compat_mode": "native_tssh",
            "config_alias": "canlian",
            "interaction_profile_id": profile_id,
            "interaction_vars": {"device_index": "1"},
        },
    )
    assert missing.status_code == 400
    assert "device_ip" in missing.text

    referenced = client.delete(f"/api/settings/interaction-profiles/{profile_id}")
    assert referenced.status_code == 400
    assert "menu-a" in referenced.text

    updated = client.put(
        f"/api/settings/interaction-profiles/{profile_id}",
        json={"steps": "选择设备 => 0\nSSH22 => 0\n确认连接 => {enter}"},
    )
    assert updated.status_code == 200
    assert "device_ip" not in updated.json()["steps"]


def test_provider_can_disable_tool_list_changes(tmp_path: Path) -> None:
    from types import SimpleNamespace

    repo = FakeRepo()
    service = SettingsService(repo, SecretBox(tmp_path / "settings.key"))
    created = service.create_provider(
        provider_payload(supports_tool_list_change=False)
    )
    assert created["supports_tool_list_change"] is False
    repo.app_settings = SimpleNamespace(
        default_knowledge_scope="public",
        default_max_iterations=8,
        default_system_prompt=None,
        approval_ttl_minutes=30,
        context_max_tokens=12000,
    )
    base = Settings(base_url="http://base/v1", api_key="base-key", model="base-model")
    resolved = service.resolve_runtime_settings(base, provider_id=created["id"])
    assert resolved.supports_tool_list_change is False

    enabled = service.update_provider(created["id"], {"supports_tool_list_change": True})
    assert enabled["supports_tool_list_change"] is True
    resolved = service.resolve_runtime_settings(base, provider_id=created["id"])
    assert resolved.supports_tool_list_change is True

    default = service.create_provider(provider_payload(name="默认连接", model="m2"))
    assert default["supports_tool_list_change"] is True


def test_global_embedding_is_optional_and_encrypted(tmp_path: Path) -> None:
    client, _, service = make_client(tmp_path)
    client.post(
        "/api/settings/model-providers",
        json=provider_payload(
            embedding_base_url=None, embedding_api_key=None, embedding_model=None
        ),
    )
    initial = client.get("/api/settings/embedding").json()
    assert initial == {
        "enabled": False,
        "base_url": None,
        "model": None,
        "has_api_key": False,
        "legacy": False,
        "configured": False,
    }
    base = Settings(base_url="http://10.0.0.1:10001/v1", api_key="k", model="m")
    assert service.resolve_runtime_settings(base).embedding_configured is False

    updated = client.put(
        "/api/settings/embedding",
        json={
            "enabled": True,
            "base_url": "https://embed.example/v1",
            "model": "embedding-1",
            "api_key": "embed-secret",
        },
    ).json()
    assert updated["configured"] is True
    assert updated["has_api_key"] is True
    assert "embed-secret" not in str(updated)

    resolved = service.resolve_runtime_settings(base)
    assert resolved.embedding_configured is True
    assert resolved.embedding_model == "embedding-1"
    assert resolved.embedding_api_key == "embed-secret"

    disabled = client.put("/api/settings/embedding", json={"enabled": False}).json()
    assert disabled["enabled"] is False
    resolved = service.resolve_runtime_settings(base)
    assert resolved.embedding_configured is False
    assert resolved.embedding_model == ""

    invalid = client.put(
        "/api/settings/embedding",
        json={"enabled": True, "base_url": "", "model": ""},
    )
    assert invalid.status_code == 400


def test_legacy_provider_embedding_is_used_until_migrated(tmp_path: Path) -> None:
    client, _, service = make_client(tmp_path)
    client.post("/api/settings/model-providers", json=provider_payload())

    settings = client.get("/api/settings/embedding").json()

    assert settings["enabled"] is True
    assert settings["legacy"] is True
    assert settings["model"] == "embedding-1"
    base = Settings(base_url="http://10.0.0.1:10001/v1", api_key="k", model="m")
    assert service.resolve_runtime_settings(base).embedding_configured is True


def test_runtime_exposes_budget_extra_body_and_tool_flag(tmp_path: Path) -> None:
    repo = FakeRepo()
    service = SettingsService(repo, SecretBox(tmp_path / "settings.key"))
    provider = service.create_provider(provider_payload())
    service.update_provider(provider["id"], {"protocol": "anthropic"})
    entry = service.list_provider_models(provider["id"])[0]
    service.update_provider_model_entry(
        entry["id"],
        {
            "reasoning_mode": "budget",
            "reasoning_budget_tokens": 2048,
            "extra_body": {"top_k": 5, "metadata": {"user_id": "u1"}},
            "supports_tools": False,
        },
    )
    base = Settings(base_url="http://base/v1", api_key="k", model="base")

    resolved = service.resolve_runtime_settings(
        base, provider_id=provider["id"], model_entry_id=entry["id"]
    )

    assert resolved.model_protocol == "anthropic"
    assert resolved.reasoning_effort is None
    assert resolved.reasoning_budget_tokens == 2048
    assert resolved.extra_body == {"top_k": 5, "metadata": {"user_id": "u1"}}
    assert resolved.supports_tools is False
