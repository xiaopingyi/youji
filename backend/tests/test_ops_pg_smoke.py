"""PostgreSQL 存储冒烟：JSONB、时区、唯一约束、观测/Wiki/备份最小链路。

默认跳过；CI 设置 OPS_AGENT_TEST_PG_URL 后运行，并使用独立 schema。
"""

from __future__ import annotations

import os
import uuid

import pytest
from sqlalchemy import create_engine, text

from core.db import init_db, make_session_factory
from ops_agent.ops.collectors import CollectorResult, Fact
from ops_agent.ops.observations import ingest_scan
from ops_agent.ops.wiki import refresh_server_wiki
from ops_agent.repo import SqlRepository

PG_URL = os.environ.get("OPS_AGENT_TEST_PG_URL", "").strip()


@pytest.mark.skipif(not PG_URL, reason="需要 OPS_AGENT_TEST_PG_URL")
def test_postgres_p0_storage_roundtrip() -> None:
    schema = f"ops_e2e_{uuid.uuid4().hex[:10]}"
    admin = create_engine(PG_URL, isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        public_ops = conn.execute(
            text(
                "SELECT 1 FROM information_schema.tables "
                "WHERE table_schema = 'public' AND table_name = 'ops_jobs'"
            )
        ).scalar()
        if public_ops:
            tables = list(
                conn.execute(
                    text(
                        "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
                    )
                ).scalars()
            )
            quoted_schema = '"' + schema.replace('"', '""') + '"'
            for table in tables:
                quoted_table = '"' + str(table).replace('"', '""') + '"'
                conn.execute(
                    text(
                        f"CREATE TABLE {quoted_schema}.{quoted_table} "
                        f"(LIKE public.{quoted_table} INCLUDING ALL)"
                    )
                )
    engine = None
    try:
        with admin.connect() as conn:
            try:
                conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
            except Exception:
                installed = conn.execute(
                    text("SELECT 1 FROM pg_extension WHERE extname = 'vector'")
                ).scalar()
                if not installed:
                    pytest.skip("PostgreSQL 未安装 pgvector")
        engine = create_engine(
            PG_URL,
            connect_args={"options": f"-csearch_path={schema},public"},
        )
        init_db(engine)
        repo = SqlRepository(make_session_factory(engine))
        workspace = repo.create_workspace(
            name="pg-e2e", description=None, folders=[], instructions=None
        )
        workspace_id = workspace.id
        repo.add_project_resource(workspace_id, "web-1")
        ingest_scan(
            repo,
            workspace_id=workspace_id,
            server_id="web-1",
            results=[
                CollectorResult(
                    "identity",
                    "success",
                    [Fact("identity", "os.name", "Ubuntu 24.04")],
                    "evidence",
                )
            ],
            mode="quick",
        )
        pages = refresh_server_wiki(repo, workspace_id, "web-1")
        assert pages
        assert any(page.category == "identity" for page in pages)

        with engine.connect() as conn:
            payload_type = conn.execute(
                text(
                    "SELECT data_type FROM information_schema.columns "
                    "WHERE table_schema = :schema AND table_name = 'ops_jobs' "
                    "AND column_name = 'payload'"
                ),
                {"schema": schema},
            ).scalar()
            created_type = conn.execute(
                text(
                    "SELECT data_type FROM information_schema.columns "
                    "WHERE table_schema = :schema AND table_name = 'ops_jobs' "
                    "AND column_name = 'created_at'"
                ),
                {"schema": schema},
            ).scalar()
            content_type = conn.execute(
                text(
                    "SELECT data_type FROM information_schema.columns "
                    "WHERE table_schema = :schema AND table_name = 'wiki_pages' "
                    "AND column_name = 'content_json'"
                ),
                {"schema": schema},
            ).scalar()
        assert payload_type == "jsonb"
        assert content_type == "jsonb"
        assert created_type == "timestamp with time zone"

        first = repo.create_ops_job(
            job_type="scan",
            workspace_id=workspace_id,
            payload={"servers": ["web-1"]},
            idempotency_key="same-job",
        )
        second = repo.create_ops_job(
            job_type="scan",
            workspace_id=workspace_id,
            payload={"servers": ["web-1"]},
            idempotency_key="same-job",
        )
        assert first.id == second.id

        record = repo.create_file_backup(
            workspace_id=workspace_id,
            server_id="web-1",
            source_path="/tmp/pg-e2e.conf",
            backup_path="/tmp/pg-e2e.conf.enc",
            kind="text",
            destination="local",
            size_bytes=12,
            sha256="a" * 64,
            rule_id=None,
            version=1,
            expires_at=None,
        )
        assert repo.get_file_backup(record.id) is not None
        assert repo.list_facts(workspace_id, "web-1")
    finally:
        if engine is not None:
            engine.dispose()
        with admin.connect() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        admin.dispose()
