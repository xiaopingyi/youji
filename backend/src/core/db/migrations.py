"""建表与增量结构升级。"""

from __future__ import annotations

import logging

from sqlalchemy import inspect, text
from sqlalchemy.engine import Engine

from core.db import models as _models  # noqa: F401  确保所有表已注册
from core.db.base import Base

logger = logging.getLogger(__name__)

# 一次性的数据维护跑完就记账，避免每次启动都全表扫描
_DATA_MIGRATIONS_TABLE = "data_migrations"
_CUMULATIVE_COMPACT_MIGRATION = "compact_cumulative_run_events_v1"
_VACUUM_MIN_BYTES = 8 * 1024 * 1024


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


def _ensure_data_migrations(engine: Engine) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                f"CREATE TABLE IF NOT EXISTS {_DATA_MIGRATIONS_TABLE} ("
                "name VARCHAR(64) PRIMARY KEY, "
                "applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)"
            )
        )


def _data_migration_done(engine: Engine, name: str) -> bool:
    with engine.connect() as conn:
        row = conn.execute(
            text(f"SELECT 1 FROM {_DATA_MIGRATIONS_TABLE} WHERE name = :name"),
            {"name": name},
        ).first()
    return row is not None


def _mark_data_migration(engine: Engine, name: str) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                f"INSERT INTO {_DATA_MIGRATIONS_TABLE} (name) VALUES (:name) "
                "ON CONFLICT (name) DO NOTHING"
            ),
            {"name": name},
        )


def _compact_cumulative_run_events(engine: Engine, *, force: bool = False) -> int:
    """历史累计快照回填：同一段里只保留最新一条。

    assistant_thinking / assistant_delta 每行都是「到目前为止的全文」，
    旧行全是新行的前缀，删掉不丢可回放的信息。写入侧已经实时保持这个形状，
    这里只处理升级前留下的数据。
    """
    from core.db import CUMULATIVE_EVENT_KINDS, SNAPSHOT_NEUTRAL_KINDS

    _ensure_data_migrations(engine)
    if not force and _data_migration_done(engine, _CUMULATIVE_COMPACT_MIGRATION):
        return 0

    kinds = ",".join(f"'{item}'" for item in sorted(CUMULATIVE_EVENT_KINDS))
    neutral = ",".join(
        f"'{item}'"
        for item in sorted(CUMULATIVE_EVENT_KINDS | SNAPSHOT_NEUTRAL_KINDS)
    )
    sql = (
        "WITH ordered AS ("
        "  SELECT id, run_id, kind, seq,"
        "    SUM(CASE WHEN kind NOT IN (" + neutral + ") THEN 1 ELSE 0 END)"
        "      OVER (PARTITION BY run_id ORDER BY seq"
        "            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS blk"
        "  FROM run_events"
        "), ranked AS ("
        "  SELECT id, ROW_NUMBER() OVER ("
        "    PARTITION BY run_id, kind, blk ORDER BY seq DESC) AS rn"
        "  FROM ordered WHERE kind IN (" + kinds + ")"
        ")"
        " DELETE FROM run_events WHERE id IN (SELECT id FROM ranked WHERE rn > 1)"
    )
    with engine.begin() as conn:
        deleted = int(conn.execute(text(sql)).rowcount or 0)
        # SQLite 对 CTE 包裹的 DELETE 给不出 rowcount，用 changes() 补
        if deleted < 0 and engine.dialect.name == "sqlite":
            deleted = int(conn.exec_driver_sql("SELECT changes()").scalar() or 0)
    _mark_data_migration(engine, _CUMULATIVE_COMPACT_MIGRATION)

    if deleted:
        logger.info("累计快照紧凑：删除 %s 条历史快照", deleted)
    _vacuum_if_worthwhile(engine)
    return deleted


def _vacuum_if_worthwhile(engine: Engine) -> None:
    """删除只归还到空闲页表，VACUUM 才真正缩小文件；回收不足时不动。"""
    if engine.dialect.name != "sqlite":
        return
    try:
        with engine.connect() as conn:
            page_size = int(conn.exec_driver_sql("PRAGMA page_size").scalar() or 0)
            free_pages = int(
                conn.exec_driver_sql("PRAGMA freelist_count").scalar() or 0
            )
        if page_size * free_pages < _VACUUM_MIN_BYTES:
            return
        with engine.execution_options(isolation_level="AUTOCOMMIT").connect() as conn:
            conn.exec_driver_sql("VACUUM")
        logger.info("已回收空闲页 %.1fMB", page_size * free_pages / 1048576)
    except Exception:
        # 空间不足等情况不影响启动，空闲页会被后续写入复用
        logger.warning("数据库收缩失败，稍后可手动 VACUUM", exc_info=True)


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
    _ensure_column(
        engine,
        "sessions",
        "plan_approval",
        "plan_approval BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(
        engine,
        "sessions",
        "goal_mode",
        "goal_mode BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(
        engine,
        "sessions",
        "goal_max_rounds",
        "goal_max_rounds INTEGER NOT NULL DEFAULT 10",
    )
    _ensure_column(
        engine,
        "task_states",
        "goal_status",
        "goal_status VARCHAR(16) NOT NULL DEFAULT 'idle'",
    )
    _ensure_column(
        engine,
        "task_states",
        "goal_rounds",
        "goal_rounds INTEGER NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "task_states",
        "goal_max_rounds",
        "goal_max_rounds INTEGER NOT NULL DEFAULT 10",
    )
    _ensure_column(
        engine,
        "task_states",
        "plan_approved",
        "plan_approved BOOLEAN NOT NULL DEFAULT FALSE",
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
    _ensure_column(engine, "sessions", "last_run_at", "last_run_at DATETIME")
    _ensure_column(engine, "documents", "workspace_id", "workspace_id VARCHAR(36)")
    _ensure_column(
        engine,
        "documents",
        "archived_at",
        "archived_at DATETIME",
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
        "archived_at DATETIME",
    )
    _ensure_column(engine, "workspaces", "icon", "icon VARCHAR(32)")
    _ensure_column(engine, "workspaces", "color", "color VARCHAR(16)")
    _ensure_column(
        engine,
        "workspaces",
        "sort_order",
        "sort_order INTEGER NOT NULL DEFAULT 0",
    )
    _ensure_column(
        engine,
        "library_items",
        "permissions",
        "permissions JSON DEFAULT '{}'",
    )
    _ensure_column(
        engine,
        "workspaces",
        "index_enabled",
        "index_enabled BOOLEAN NOT NULL DEFAULT TRUE",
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
        engine, "runs", "parent_run_id", "parent_run_id VARCHAR(36)"
    )
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS ix_runs_parent_run_id "
                    "ON runs (parent_run_id)"
                )
            )
    except Exception:
        # 部分旧版 SQLite 不支持 IF NOT EXISTS；索引缺失只影响查询性能。
        pass
    _ensure_column(
        engine,
        "mcp_servers",
        "trust_readonly_annotations",
        "trust_readonly_annotations BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(engine, "mcp_servers", "preset_id", "preset_id VARCHAR(64)")
    _ensure_column(engine, "mcp_servers", "workspace_id", "workspace_id VARCHAR(36)")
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
        "last_diagnosed_at DATETIME",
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
        "last_escalated_at DATETIME",
    )
    _ensure_column(
        engine,
        "library_items",
        "catalog_key",
        "catalog_key VARCHAR(64)",
    )
    _redact_approval_summaries(engine)
    _compact_cumulative_run_events(engine)
    from core.extensions.registry import migrate_database

    migrate_database(engine)
