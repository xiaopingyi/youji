"""建表与增量结构升级。"""

from __future__ import annotations

from sqlalchemy import inspect, text
from sqlalchemy.engine import Engine

from core.db import models as _models  # noqa: F401  确保所有表已注册
from core.db.base import Base


def _ensure_column(engine: Engine, table: str, column: str, definition: str) -> None:
    inspector = inspect(engine)
    if table not in inspector.get_table_names():
        return
    if column in {item["name"] for item in inspector.get_columns(table)}:
        return
    with engine.begin() as conn:
        conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {definition}"))


def _redact_approval_summaries(engine: Engine) -> None:
    """历史审批摘要可能包含命令行凭据；启动时按当前规则补齐脱敏。"""
    from core.redaction import redact_text

    with engine.begin() as conn:
        rows = conn.execute(text("SELECT id, summary FROM approvals")).fetchall()
        for approval_id, summary in rows:
            original = summary or ""
            redacted = redact_text(original)
            if redacted != original:
                conn.execute(
                    text("UPDATE approvals SET summary = :summary WHERE id = :id"),
                    {"summary": redacted, "id": approval_id},
                )


def init_db(engine: Engine) -> None:
    from importlib import import_module

    from core.extensions.registry import ensure_ready, schema_modules

    ensure_ready()
    for module in schema_modules():
        import_module(module)
    Base.metadata.create_all(engine)
    _ensure_column(
        engine,
        "app_settings",
        "context_max_tokens",
        "context_max_tokens INTEGER NOT NULL DEFAULT 12000",
    )
    _ensure_column(
        engine,
        "sessions",
        "model_provider_id",
        "model_provider_id VARCHAR(36)",
    )
    _ensure_column(
        engine,
        "sessions",
        "model_entry_id",
        "model_entry_id VARCHAR(36)",
    )
    _ensure_column(
        engine,
        "model_providers",
        "protocol",
        "protocol VARCHAR(16) NOT NULL DEFAULT 'openai'",
    )
    _ensure_column(
        engine,
        "sessions",
        "permission_mode",
        "permission_mode VARCHAR(16) NOT NULL DEFAULT 'auto'",
    )
    _ensure_column(engine, "sessions", "workspace_id", "workspace_id VARCHAR(36)")
    _ensure_column(
        engine,
        "sessions",
        "share_memory",
        "share_memory BOOLEAN NOT NULL DEFAULT TRUE",
    )
    _ensure_column(
        engine, "sessions", "pinned", "pinned BOOLEAN NOT NULL DEFAULT FALSE"
    )
    _ensure_column(
        engine, "sessions", "unread", "unread BOOLEAN NOT NULL DEFAULT FALSE"
    )
    _ensure_column(engine, "sessions", "last_run_status", "last_run_status VARCHAR(24)")
    last_run_at_type = (
        "TIMESTAMP WITH TIME ZONE"
        if engine.dialect.name == "postgresql"
        else "DATETIME"
    )
    _ensure_column(
        engine, "sessions", "last_run_at", f"last_run_at {last_run_at_type}"
    )
    _ensure_column(engine, "documents", "workspace_id", "workspace_id VARCHAR(36)")
    _ensure_column(
        engine,
        "documents",
        "archived_at",
        f"archived_at {last_run_at_type}",
    )
    _ensure_column(
        engine,
        "workspaces",
        "retrieval_revision",
        "retrieval_revision INTEGER NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "workspaces",
        "archived_at",
        f"archived_at {last_run_at_type}",
    )
    _ensure_column(
        engine,
        "app_settings",
        "global_knowledge_revision",
        "global_knowledge_revision INTEGER NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine, "scheduled_tasks", "workspace_id", "workspace_id VARCHAR(36)"
    )
    _ensure_column(
        engine,
        "model_providers",
        "context_window",
        "context_window INTEGER NOT NULL DEFAULT 128000",
    )
    _ensure_column(
        engine,
        "model_providers",
        "max_output_tokens",
        "max_output_tokens INTEGER NOT NULL DEFAULT 4096",
    )
    _ensure_column(
        engine,
        "model_providers",
        "context_source",
        "context_source VARCHAR(16) NOT NULL DEFAULT 'manual'",
    )
    _ensure_column(
        engine,
        "model_providers",
        "context_budget_tokens",
        "context_budget_tokens INTEGER NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "model_providers",
        "input_price_per_million",
        "input_price_per_million FLOAT NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "model_providers",
        "output_price_per_million",
        "output_price_per_million FLOAT NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "app_settings",
        "context_ref_retention_days",
        "context_ref_retention_days INTEGER NOT NULL DEFAULT 30",
    )
    _ensure_column(
        engine,
        "app_settings",
        "run_max_total_tokens",
        "run_max_total_tokens INTEGER NOT NULL DEFAULT 200000",
    )
    _ensure_column(
        engine,
        "app_settings",
        "run_max_active_seconds",
        "run_max_active_seconds INTEGER NOT NULL DEFAULT 900",
    )
    _ensure_column(
        engine,
        "app_settings",
        "run_max_tool_calls",
        "run_max_tool_calls INTEGER NOT NULL DEFAULT 30",
    )
    _ensure_column(
        engine,
        "app_settings",
        "run_max_cost_usd",
        "run_max_cost_usd FLOAT NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "usage_records",
        "cost_usd",
        "cost_usd FLOAT NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "app_settings",
        "experts_seeded",
        "experts_seeded BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(
        engine, "messages", "attachment_ids", "attachment_ids JSON DEFAULT '[]'"
    )
    _ensure_column(
        engine, "runs", "attachment_ids", "attachment_ids JSON DEFAULT '[]'"
    )
    _ensure_column(
        engine,
        "runs",
        "auto_continue",
        "auto_continue BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(engine, "documents", "project_alias", "project_alias VARCHAR(64)")
    _ensure_column(
        engine, "runs", "scheduled_task_id", "scheduled_task_id VARCHAR(36)"
    )
    _ensure_column(
        engine,
        "mcp_servers",
        "trust_readonly_annotations",
        "trust_readonly_annotations BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(engine, "mcp_servers", "preset_id", "preset_id VARCHAR(64)")
    _ensure_column(
        engine,
        "model_providers",
        "supports_tool_list_change",
        "supports_tool_list_change BOOLEAN NOT NULL DEFAULT TRUE",
    )
    _ensure_column(
        engine,
        "provider_models",
        "supports_tool_list_change",
        "supports_tool_list_change BOOLEAN NOT NULL DEFAULT TRUE",
    )
    _ensure_column(
        engine,
        "app_settings",
        "embedding_enabled",
        "embedding_enabled BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(engine, "app_settings", "embedding_base_url", "embedding_base_url VARCHAR(500)")
    _ensure_column(engine, "app_settings", "embedding_model", "embedding_model VARCHAR(200)")
    _ensure_column(
        engine, "app_settings", "embedding_api_key_ciphertext", "embedding_api_key_ciphertext TEXT"
    )
    _ensure_column(engine, "approvals", "lease_scope", "lease_scope JSON")
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_documents_project_alias "
                "ON documents (project_alias)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_runs_scheduled_task_id "
                "ON runs (scheduled_task_id)"
            )
        )
        for table in ("sessions", "documents", "scheduled_tasks"):
            conn.execute(
                text(
                    f"CREATE INDEX IF NOT EXISTS ix_{table}_workspace_id "
                    f"ON {table} (workspace_id)"
                )
            )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_documents_archived_at "
                "ON documents (archived_at)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_workspaces_archived_at "
                "ON workspaces (archived_at)"
            )
        )
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_memory_entries_workspace_status "
                "ON memory_entries (workspace_id, status)"
            )
        )
    with engine.begin() as conn:
        # 老数据回填会话级运行状态，后续由运行状态流转持续维护
        conn.execute(
            text(
                "UPDATE sessions SET last_run_status = ("
                "SELECT runs.status FROM runs "
                "WHERE runs.session_id = sessions.id "
                "ORDER BY runs.created_at DESC LIMIT 1"
                ") WHERE last_run_status IS NULL"
            )
        )
        conn.execute(
            text(
                "UPDATE sessions SET last_run_at = ("
                "SELECT COALESCE(runs.finished_at, runs.started_at, runs.created_at) "
                "FROM runs WHERE runs.session_id = sessions.id "
                "ORDER BY runs.created_at DESC LIMIT 1"
                ") WHERE last_run_at IS NULL"
            )
        )
    with engine.begin() as conn:
        # 工作流功能已移除；启动时清理历史表（先删子表）
        conn.execute(text("DROP TABLE IF EXISTS workflow_versions"))
        conn.execute(text("DROP TABLE IF EXISTS workflows"))
    _ensure_column(
        engine, "runs", "read_only", "read_only BOOLEAN NOT NULL DEFAULT FALSE"
    )
    _ensure_column(
        engine,
        "alert_instances",
        "diagnostic_run_id",
        "diagnostic_run_id VARCHAR(36)",
    )
    _ensure_column(
        engine,
        "alert_instances",
        "last_diagnosed_at",
        f"last_diagnosed_at {last_run_at_type}",
    )
    _ensure_column(
        engine,
        "wiki_versions",
        "pinned",
        "pinned BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(engine, "alert_rules", "server_id", "server_id VARCHAR(64)")
    _ensure_column(engine, "alert_rules", "path_glob", "path_glob VARCHAR(500)")
    _ensure_column(
        engine, "notification_routes", "metric_glob", "metric_glob VARCHAR(200)"
    )
    _ensure_column(
        engine,
        "alert_instances",
        "escalation_level",
        "escalation_level INTEGER NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "alert_instances",
        "last_escalated_at",
        f"last_escalated_at {last_run_at_type}",
    )
    _redact_approval_summaries(engine)
    from core.extensions.registry import migrate_database

    migrate_database(engine)
    if engine.dialect.name != "postgresql":
        return
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_document_chunks_embedding "
                "ON document_chunks USING hnsw (embedding vector_cosine_ops)"
            )
        )
        # create_all 不会给已存在的表补列；这里做幂等的结构升级
        conn.execute(
            text("ALTER TABLE runs ADD COLUMN IF NOT EXISTS agent_version_id VARCHAR(36)")
        )
