"""旧密文列迁移到 secrets 表，并在迁移后删除旧列。"""

from __future__ import annotations

import json
from pathlib import Path

from sqlalchemy import create_engine, inspect, text

from core.db import init_db, make_session_factory
from core.db.migrations import _drop_legacy_secret_columns, _migrate_secrets
from core.secret_store import SecretBox
from ops_agent.repo import SqlRepository


def test_legacy_ciphertext_columns_move_to_secrets(tmp_path: Path) -> None:
    engine = create_engine(f"sqlite:///{tmp_path / 'legacy.db'}")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    box = SecretBox(tmp_path / "settings.key")

    provider = repo.create_model_provider(
        name="旧连接",
        base_url="https://legacy.example/v1",
        model="legacy-model",
        enabled=True,
    )
    mcp = repo.create_mcp_server(
        name="legacy-mcp", command="npx", args=[]
    )
    tool = repo.create_custom_tool(
        name="legacy-tool",
        description="旧工具",
        method="GET",
        url="https://legacy.example/echo",
    )
    repo.create_app_settings()
    provider_cipher = box.encrypt("legacy-api-key")
    env_cipher = box.encrypt(json.dumps({"TOKEN": "legacy-env"}))
    embedding_cipher = box.encrypt("legacy-embedding-key")
    headers_cipher = box.encrypt(json.dumps({"X-Api-Key": "legacy-tool-key"}))

    # 模拟升级前数据库：补回旧列并写入密文。
    with engine.begin() as conn:
        conn.execute(
            text("ALTER TABLE model_providers ADD COLUMN api_key_ciphertext TEXT")
        )
        conn.execute(
            text(
                "ALTER TABLE model_providers "
                "ADD COLUMN embedding_api_key_ciphertext TEXT"
            )
        )
        conn.execute(
            text("ALTER TABLE app_settings ADD COLUMN embedding_api_key_ciphertext TEXT")
        )
        conn.execute(
            text("ALTER TABLE mcp_servers ADD COLUMN env_ciphertext TEXT")
        )
        conn.execute(
            text("ALTER TABLE custom_tools ADD COLUMN headers_ciphertext TEXT")
        )
        conn.execute(
            text(
                "UPDATE model_providers SET api_key_ciphertext = :key, "
                "embedding_api_key_ciphertext = :embedding WHERE id = :id"
            ),
            {
                "key": provider_cipher,
                "embedding": embedding_cipher,
                "id": provider.id,
            },
        )
        conn.execute(
            text(
                "UPDATE app_settings SET embedding_api_key_ciphertext = :key "
                "WHERE id = 'default'"
            ),
            {"key": embedding_cipher},
        )
        conn.execute(
            text("UPDATE mcp_servers SET env_ciphertext = :env WHERE id = :id"),
            {"env": env_cipher, "id": mcp.id},
        )
        conn.execute(
            text(
                "UPDATE custom_tools SET headers_ciphertext = :headers "
                "WHERE id = :id"
            ),
            {"headers": headers_cipher, "id": tool.id},
        )

    _migrate_secrets(engine)
    _drop_legacy_secret_columns(engine)

    assert repo.get_secret(f"secret://model/{provider.id}/apiKey") == provider_cipher
    assert (
        repo.get_secret(f"secret://model/{provider.id}/embeddingApiKey")
        == embedding_cipher
    )
    assert (
        repo.get_secret("secret://embedding/default/apiKey") == embedding_cipher
    )
    assert repo.get_secret(f"secret://mcp/{mcp.id}/env") == env_cipher
    assert box.decrypt(repo.get_secret(f"secret://mcp/{mcp.id}/env")) == json.dumps(
        {"TOKEN": "legacy-env"}
    )
    tool_ref = f"secret://custom_tool/{tool.id}/headers"
    assert repo.get_secret(tool_ref) == headers_cipher
    assert box.decrypt(repo.get_secret(tool_ref)) == json.dumps(
        {"X-Api-Key": "legacy-tool-key"}
    )

    inspector = inspect(engine)
    provider_columns = {
        item["name"] for item in inspector.get_columns("model_providers")
    }
    assert "api_key_ciphertext" not in provider_columns
    assert "embedding_api_key_ciphertext" not in provider_columns
    settings_columns = {
        item["name"] for item in inspector.get_columns("app_settings")
    }
    assert "embedding_api_key_ciphertext" not in settings_columns
    mcp_columns = {item["name"] for item in inspector.get_columns("mcp_servers")}
    assert "env_ciphertext" not in mcp_columns
    tool_columns = {item["name"] for item in inspector.get_columns("custom_tools")}
    assert "headers_ciphertext" not in tool_columns
