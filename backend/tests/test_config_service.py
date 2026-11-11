"""settings.json 写入、文件优先重载与数据库投影同步。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.errors import ConfigurationError
from core.secret_store import SecretBox
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository
from ops_agent.settings.config_service import ConfigService
from ops_agent.settings.file import SettingsFileError


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _seed(repo: SqlRepository, secret_box: SecretBox):
    repo.create_app_settings(default_max_iterations=9, embedding_enabled=False)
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
    mcp = repo.create_mcp_server(
        name="rea",
        command="npx",
        args=["-y", "rea-agents@6.8.0"],
        approval_mode="ask",
    )
    repo.put_secrets(
        {
            f"secret://mcp/{mcp.id}/env": secret_box.encrypt(
                json.dumps({"REA_TOKEN": "old-token"})
            )
        }
    )
    return provider, mcp


def _service(tmp_path: Path, repo: SqlRepository, secret_box: SecretBox):
    return ConfigService(
        repo,
        secret_box,
        Settings.from_env({}),
        path=tmp_path / "settings.json",
    )


def test_ensure_file_exports_and_records_revision(tmp_path: Path) -> None:
    repo = _repo()
    secret_box = SecretBox(tmp_path / "settings.key")
    provider, _ = _seed(repo, secret_box)
    service = _service(tmp_path, repo, secret_box)

    assert service.ensure_file() is True
    assert service.ensure_file() is False

    state = repo.get_config_state()
    assert state is not None
    assert state.revision == 1
    assert state.source_hash
    assert state.last_error is None
    assert state.source_path == str(service.path)
    assert repo.get_model_provider(provider.id) is not None
    assert "sk-live-plain" not in service.path.read_text(encoding="utf-8")


def test_mutate_writes_file_and_syncs_projection(tmp_path: Path) -> None:
    repo = _repo()
    secret_box = SecretBox(tmp_path / "settings.key")
    provider, mcp = _seed(repo, secret_box)
    service = _service(tmp_path, repo, secret_box)
    service.ensure_file()
    new_ref = f"secret://mcp/{mcp.id}/NEW_TOKEN"

    def transform(document):
        exported = next(
            item for item in document.models.providers if item.id == provider.id
        )
        exported.name = "改名后的连接"
        exported.models[0].context_window = 64000
        mcp_config = document.mcp.servers[0]
        mcp_config.env["NEW_TOKEN"] = new_ref
        document.mcp.servers = [
            item for item in document.mcp.servers if item.id == mcp.id
        ]
        return document

    service.mutate(transform, secret_values={new_ref: "new-token-value"})

    updated = repo.get_model_provider(provider.id)
    assert updated is not None
    assert updated.name == "改名后的连接"
    entries = repo.list_provider_models(provider.id)
    assert entries[0].context_window == 64000
    stored = repo.list_secrets(f"secret://mcp/{mcp.id}/")
    assert f"secret://mcp/{mcp.id}/env" not in stored
    env = {
        ref.rsplit("/", 1)[-1]: secret_box.decrypt(ciphertext)
        for ref, ciphertext in stored.items()
    }
    assert env == {"REA_TOKEN": "old-token", "NEW_TOKEN": "new-token-value"}
    assert repo.get_config_state().revision == 2
    records, _ = repo.list_audit_logs(action="config.apply", limit=1)
    assert records[0].metadata_json["revision"] == 2


def test_reload_applies_external_edit_once(tmp_path: Path) -> None:
    repo = _repo()
    secret_box = SecretBox(tmp_path / "settings.key")
    provider, _ = _seed(repo, secret_box)
    service = _service(tmp_path, repo, secret_box)
    service.ensure_file()

    payload = json.loads(service.path.read_text(encoding="utf-8"))
    exported = next(
        item for item in payload["models"]["providers"] if item["id"] == provider.id
    )
    exported["name"] = "手工改名"
    service.path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    first = service.reload_if_changed()
    assert first["applied"] is True
    assert repo.get_model_provider(provider.id).name == "手工改名"
    assert service.reload_if_changed()["applied"] is False


def test_reload_keeps_last_good_version_on_invalid_file(tmp_path: Path) -> None:
    repo = _repo()
    secret_box = SecretBox(tmp_path / "settings.key")
    provider, _ = _seed(repo, secret_box)
    service = _service(tmp_path, repo, secret_box)
    service.ensure_file()
    revision = repo.get_config_state().revision

    service.path.write_text("{broken", encoding="utf-8")

    with pytest.raises(SettingsFileError):
        service.reload_if_changed()
    state = repo.get_config_state()
    assert state.last_error is not None
    assert state.revision == revision
    assert repo.get_model_provider(provider.id).name == "本地模型"


def test_apply_rejects_missing_secret_without_writing_file(tmp_path: Path) -> None:
    repo = _repo()
    secret_box = SecretBox(tmp_path / "settings.key")
    _seed(repo, secret_box)
    service = _service(tmp_path, repo, secret_box)
    service.ensure_file()
    before = service.path.read_text(encoding="utf-8")
    revision = repo.get_config_state().revision

    document = service.current_document()
    document.models.providers.append(
        document.models.providers[0].model_copy(
            update={
                "id": "p-new",
                "name": "新连接",
                "api_key": "secret://model/p-new/apiKey",
                "models": [],
            }
        )
    )

    with pytest.raises(ConfigurationError, match="没有对应密文"):
        service.apply(document)

    assert service.path.read_text(encoding="utf-8") == before
    assert repo.get_config_state().revision == revision
    assert repo.get_config_state().last_error is not None
    assert repo.get_model_provider("p-new") is None
