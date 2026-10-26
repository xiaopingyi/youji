"""API 依赖上下文：缓存仓储/服务，并提供路由共享的运行时操作。"""

from __future__ import annotations

import time
from typing import Any

from fastapi import HTTPException

from ops_agent.config import Settings
from core.custom_tools import CustomToolService
from core.db import init_db, make_engine, make_session_factory
from core.embedding import EmbeddingClient, EmbeddingError, build_embedding_client
from core.mcp_client import McpManager
from core.mcp_service import McpSettingsService
from core.notifications import NotificationService
from ops_agent.repo import SqlRepository
from core.secret_store import SecretBox
from ops_agent.settings_service import (
    ConfigurationError,
    SettingsError,
    SettingsNotFound,
    SettingsService,
)
from core.storage import ensure_database_url
from core.tool_catalog import ToolDescriptor
from ops_agent.tools import build_registry


def build_repo() -> SqlRepository:
    settings = ensure_database_url(Settings.from_env())
    engine = make_engine(settings)
    init_db(engine)
    repository = SqlRepository(make_session_factory(engine))
    repository.backfill_session_events()
    return repository


def build_embedder(
    repo: Any | None = None, secret_box: SecretBox | None = None
) -> EmbeddingClient:
    base = ensure_database_url(Settings.from_env())
    actual_repo = repo or build_repo()
    service = SettingsService(actual_repo, secret_box or SecretBox())
    runtime = service.resolve_runtime_settings(base)
    return build_embedding_client(runtime)


class ApiDeps:
    def __init__(
        self,
        *,
        repo: Any | None = None,
        embedder: Any | None = None,
        secret_box: SecretBox | None = None,
    ) -> None:
        self._cached: dict[str, Any] = {
            "repo": repo,
            "embedder": embedder,
            "secret_box": secret_box,
            "settings_service": None,
            "mcp_service": None,
            "custom_tool_service": None,
            "notification_service": None,
            "tool_catalog": None,
        }

    def get_repo(self) -> Any:
        if self._cached["repo"] is None:
            self._cached["repo"] = build_repo()
        return self._cached["repo"]

    def get_secret_box(self) -> SecretBox:
        if self._cached["secret_box"] is None:
            self._cached["secret_box"] = SecretBox()
        return self._cached["secret_box"]

    def get_settings_service(self) -> SettingsService:
        if self._cached["settings_service"] is None:
            self._cached["settings_service"] = SettingsService(
                self.get_repo(), self.get_secret_box()
            )
        return self._cached["settings_service"]

    def get_mcp_service(self) -> McpSettingsService:
        if self._cached["mcp_service"] is None:
            self._cached["mcp_service"] = McpSettingsService(
                self.get_repo(), self.get_secret_box()
            )
        return self._cached["mcp_service"]

    def get_custom_tool_service(self) -> CustomToolService:
        if self._cached["custom_tool_service"] is None:
            self._cached["custom_tool_service"] = CustomToolService(
                self.get_repo(), self.get_secret_box()
            )
        return self._cached["custom_tool_service"]

    def get_notification_service(self) -> NotificationService:
        if self._cached["notification_service"] is None:
            self._cached["notification_service"] = NotificationService(
                self.get_repo(), self.get_secret_box()
            )
        return self._cached["notification_service"]

    def get_embedder(self) -> Any:
        """返回嵌入客户端；未启用语义检索时返回 None，检索自动退回关键词。"""
        if self._cached["embedder"] is None:
            try:
                self._cached["embedder"] = build_embedder(
                    self.get_repo(), self.get_secret_box()
                )
            except (EmbeddingError, ConfigurationError):
                self._cached["embedder"] = False
        value = self._cached["embedder"]
        return None if value is False else value

    def settings_action(self, action: Any) -> Any:
        try:
            return action()
        except SettingsNotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except SettingsError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    def invalidate_tool_catalog(self) -> None:
        self._cached["tool_catalog"] = None

    def invalidate_runtime(self) -> None:
        self._cached["embedder"] = None
        self.invalidate_tool_catalog()

    def tool_catalog_payload(self) -> dict[str, Any]:
        now = time.monotonic()
        cached_catalog = self._cached.get("tool_catalog")
        if isinstance(cached_catalog, tuple) and cached_catalog[0] > now:
            return cached_catalog[1]
        try:
            embedder = self.get_embedder()
        except HTTPException:
            embedder = None
        repo = self.get_repo()
        tools = build_registry(repo=repo, embedder=embedder)
        tools.update(self.get_custom_tool_service().build_runtime_tools())
        warnings: list[dict[str, str]] = []
        manager = McpManager(repo.list_mcp_servers(), self.get_secret_box())
        try:
            manager.start()
            tools.update(manager.tools)
            warnings = [
                {"server_id": server_id, "message": message}
                for server_id, message in manager.errors.items()
            ]
        finally:
            manager.close()
        payload = {
            "tools": [
                {
                    **ToolDescriptor.from_tool(tool).as_dict(),
                    "defer_loading": tool.defer_loading,
                }
                for tool in tools.values()
            ],
            "warnings": warnings,
        }
        self._cached["tool_catalog"] = (time.monotonic() + 60, payload)
        return payload
