"""settings.json 契约：导出、原子写、往返与非法输入。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.secret_store import SecretBox
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository
from ops_agent.settings.file import (
    SettingsDocument,
    SettingsFileError,
    build_settings_document,
    dumps_settings,
    ensure_settings_file,
    load_settings_document,
    settings_file_path,
    write_settings_document,
)


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _seed(repo: SqlRepository, secret_box: SecretBox):
    repo.create_app_settings(
        default_max_iterations=9,
        default_knowledge_scope="private",
        default_system_prompt="先看 Wiki",
        approval_ttl_minutes=15,
        context_max_tokens=8000,
        context_ref_retention_days=7,
        run_max_total_tokens=123456,
        run_max_active_seconds=60,
        run_max_tool_calls=5,
        run_max_cost_usd=1.5,
        embedding_enabled=False,
    )
    provider = repo.create_model_provider(
        name="本地模型",
        base_url="http://127.0.0.1:11434/v1",
        model="deepseek-v4.1",
        is_default=True,
        enabled=True,
    )
    repo.put_secrets(
        {
            f"secret://model/{provider.id}/apiKey": secret_box.encrypt(
                "sk-live-plain"
            )
        }
    )
    repo.create_provider_model(
        provider_id=provider.id,
        model_id="deepseek-v4.1",
        display_name="DeepSeek V4.1",
        context_window=128000,
        max_output_tokens=8192,
        is_default=True,
    )
    legacy = repo.create_model_provider(
        name="旧连接",
        base_url="https://legacy.example/v1",
        model="legacy-model",
        is_default=False,
        enabled=True,
    )
    mcp = repo.create_mcp_server(
        name="rea",
        command="npx",
        args=["-y", "rea-agents@6.8.0"],
        approval_mode="ask",
    )
    repo.put_secrets(
        {
            f"secret://mcp/{mcp.id}/env": secret_box.encrypt(
                json.dumps({"REA_TOKEN": "mcp-secret-token"})
            )
        }
    )
    repo.create_command_policy_rule(
        name="允许重启 nginx",
        effect="allow",
        matcher={"command": {"contains": ["systemctl restart nginx"]}},
        reason="常规运维操作",
        host_scope={"targets": ["web-1"]},
    )
    repo.upsert_tool_policy(
        tool_name="run_shell",
        effect="ask",
        risk_threshold="medium",
        note="远程命令需确认",
    )
    return provider, legacy, mcp


def test_export_uses_references_and_roundtrips(tmp_path: Path) -> None:
    repo = _repo()
    secret_box = SecretBox(tmp_path / "settings.key")
    provider, legacy, mcp = _seed(repo, secret_box)
    settings = Settings.from_env({})

    document = build_settings_document(repo, settings, secret_box=secret_box)

    assert document.models.default is not None
    assert document.models.default.provider_id == provider.id
    assert document.models.default.model_id == "deepseek-v4.1"
    exported = {item.id: item for item in document.models.providers}
    assert [item.id for item in exported[provider.id].models] == ["deepseek-v4.1"]
    assert exported[provider.id].api_key == f"secret://model/{provider.id}/apiKey"
    # 没有 provider_models 的旧连接按 provider.model 生成单条目录。
    assert exported[legacy.id].models[0].id == "legacy-model"
    assert document.mcp.servers[0].env == {
        "REA_TOKEN": f"secret://mcp/{mcp.id}/REA_TOKEN"
    }
    assert document.policies.approval_ttl_minutes == 15
    assert document.policies.command_rules[0].effect == "allow"
    assert document.policies.tools[0].tool_name == "run_shell"
    assert document.runtime.max_iterations == 9
    assert document.runtime.run_limits.total_tokens == 123456
    assert document.runtime.retention.context_ref_days == 7
    assert document.knowledge.scope == "private"

    text = dumps_settings(document)
    assert "sk-live-plain" not in text
    assert "mcp-secret-token" not in text

    path = tmp_path / "settings.json"
    write_settings_document(document, path)
    assert path.stat().st_mode & 0o777 == 0o600
    loaded = load_settings_document(path)
    assert loaded.model_dump() == document.model_dump()
    assert dumps_settings(loaded) == text


def test_invalid_documents_are_rejected(tmp_path: Path) -> None:
    path = tmp_path / "settings.json"
    path.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "models": {
                    "providers": [
                        {
                            "id": "p1",
                            "name": "x",
                            "baseUrl": "https://example/v1",
                            "apiKey": "sk-plain",
                        }
                    ]
                },
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(SettingsFileError, match="密钥只能写"):
        load_settings_document(path)

    path.write_text(
        json.dumps({"schemaVersion": 1, "unknown": True}), encoding="utf-8"
    )
    with pytest.raises(SettingsFileError, match="unknown"):
        load_settings_document(path)

    path.write_text('{"schemaVersion": 99}\n', encoding="utf-8")
    with pytest.raises(SettingsFileError, match="99"):
        load_settings_document(path)

    path.write_text("{not json", encoding="utf-8")
    with pytest.raises(SettingsFileError, match="合法 JSON"):
        load_settings_document(path)


def test_ensure_settings_file_does_not_overwrite(tmp_path: Path) -> None:
    repo = _repo()
    secret_box = SecretBox(tmp_path / "settings.key")
    _seed(repo, secret_box)
    path = tmp_path / "settings.json"
    path.write_text('{"schemaVersion": 1}\n', encoding="utf-8")

    target, created = ensure_settings_file(
        repo, Settings.from_env({}), path=path, secret_box=secret_box
    )

    assert target == path
    assert created is False
    assert path.read_text(encoding="utf-8") == '{"schemaVersion": 1}\n'


def test_ensure_settings_file_creates_when_missing(tmp_path: Path) -> None:
    repo = _repo()
    secret_box = SecretBox(tmp_path / "settings.key")
    _seed(repo, secret_box)
    path = tmp_path / "settings.json"

    target, created = ensure_settings_file(
        repo, Settings.from_env({}), path=path, secret_box=secret_box
    )

    assert target == path
    assert created is True
    document = load_settings_document(path)
    assert isinstance(document, SettingsDocument)
    assert document.models.providers


def test_settings_file_path_prefers_env(tmp_path: Path, monkeypatch) -> None:
    custom = tmp_path / "custom.json"
    monkeypatch.setenv("OPS_AGENT_SETTINGS_FILE", str(custom))
    assert settings_file_path() == custom

    monkeypatch.delenv("OPS_AGENT_SETTINGS_FILE")
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path))
    assert settings_file_path() == tmp_path / "settings.json"
