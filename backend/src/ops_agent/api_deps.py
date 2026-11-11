"""API 依赖上下文：缓存仓储/服务，并提供路由共享的运行时操作。"""

from __future__ import annotations

import logging
import threading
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
from ops_agent.settings.config_service import ConfigService
from ops_agent.settings_service import (
    ConfigurationError,
    SettingsError,
    SettingsNotFound,
    SettingsService,
)
from core.storage import ensure_database_url
from core.tool_catalog import ToolDescriptor
from ops_agent.tools import build_registry

logger = logging.getLogger(__name__)

# MCP 工具发现会拉起全部 stdio server，失败超时时单次可达数十秒。
# 快照单独缓存并允许过期后先用旧值、再后台刷新，避免目录请求被阻塞。
MCP_CATALOG_TTL_SECONDS = 300.0
MCP_CATALOG_RETRY_SECONDS = 30.0
TOOL_CATALOG_TTL_SECONDS = 30.0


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
            "config_service": None,
            "mcp_service": None,
            "custom_tool_service": None,
            "notification_service": None,
        }
        self._catalog_lock = threading.Lock()
        self._catalog_build_lock = threading.Lock()
        self._catalog_gen = 0
        self._catalog_payload: dict[str, Any] | None = None
        self._catalog_expires_at = 0.0
        self._mcp_gen = 0
        self._mcp_tools: dict[str, Any] = {}
        self._mcp_warnings: list[dict[str, str]] = []
        self._mcp_built = False
        self._mcp_expires_at = 0.0
        self._mcp_force = False
        self._mcp_refreshing = False

    def get_repo(self) -> Any:
        if self._cached["repo"] is None:
            self._cached["repo"] = build_repo()
        return self._cached["repo"]

    def get_secret_box(self) -> SecretBox:
        if self._cached["secret_box"] is None:
            self._cached["secret_box"] = SecretBox()
        return self._cached["secret_box"]

    def get_config_service(self) -> ConfigService:
        if self._cached["config_service"] is None:
            self._cached["config_service"] = ConfigService(
                self.get_repo(),
                self.get_secret_box(),
                Settings.from_env(),
            )
        return self._cached["config_service"]

    def get_settings_service(self) -> SettingsService:
        if self._cached["settings_service"] is None:
            self._cached["settings_service"] = SettingsService(
                self.get_repo(),
                self.get_secret_box(),
                config_service=self.get_config_service(),
            )
        return self._cached["settings_service"]

    def get_mcp_service(self) -> McpSettingsService:
        if self._cached["mcp_service"] is None:
            self._cached["mcp_service"] = McpSettingsService(
                self.get_repo(),
                self.get_secret_box(),
                config_service=self.get_config_service(),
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
        """让内置/自定义工具目录下次请求重建；MCP 快照继续复用。"""
        with self._catalog_lock:
            self._catalog_gen += 1
            self._catalog_payload = None

    def invalidate_mcp_catalog(self) -> None:
        """MCP 配置变化：后台重新发现，下一次目录请求等待新快照。"""
        with self._catalog_lock:
            self._catalog_gen += 1
            self._catalog_payload = None
            self._mcp_gen += 1
            self._mcp_expires_at = 0.0
            self._mcp_force = True
        self._start_mcp_refresh()

    def invalidate_runtime(self) -> None:
        self._cached["embedder"] = None
        self.invalidate_tool_catalog()

    def prewarm_tool_catalog(self) -> None:
        """启动后后台预热 MCP 快照，避免首个目录请求承担 server 启动耗时。"""
        self._start_mcp_refresh()

    def tool_catalog_payload(self) -> dict[str, Any]:
        now = time.monotonic()
        with self._catalog_lock:
            cached = self._catalog_payload
            if cached is not None and now < self._catalog_expires_at:
                return cached
            generation = self._catalog_gen
        mcp_tools, warnings = self._mcp_catalog_snapshot()
        try:
            embedder = self.get_embedder()
        except HTTPException:
            embedder = None
        tools = build_registry(repo=self.get_repo(), embedder=embedder)
        tools.update(self.get_custom_tool_service().build_runtime_tools())
        tools.update(mcp_tools)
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
        with self._catalog_lock:
            if generation == self._catalog_gen:
                self._catalog_payload = payload
                self._catalog_expires_at = (
                    time.monotonic() + TOOL_CATALOG_TTL_SECONDS
                )
        return payload

    def _mcp_catalog_snapshot(self) -> tuple[dict[str, Any], list[dict[str, str]]]:
        with self._catalog_lock:
            fresh = self._mcp_built and time.monotonic() < self._mcp_expires_at
            force = self._mcp_force
        if not self._mcp_built or (force and not fresh):
            self._refresh_mcp_catalog()
        elif not fresh:
            self._start_mcp_refresh()
        with self._catalog_lock:
            return dict(self._mcp_tools), list(self._mcp_warnings)

    def _start_mcp_refresh(self) -> None:
        with self._catalog_lock:
            if self._mcp_refreshing:
                return
            self._mcp_refreshing = True
        thread = threading.Thread(
            target=self._refresh_mcp_catalog,
            name="tool-catalog-mcp",
            daemon=True,
        )
        try:
            thread.start()
        except Exception:
            with self._catalog_lock:
                self._mcp_refreshing = False
            logger.exception("启动 MCP 工具目录刷新线程失败")

    def _refresh_mcp_catalog(self) -> None:
        try:
            with self._catalog_build_lock:
                with self._catalog_lock:
                    fresh = (
                        self._mcp_built
                        and not self._mcp_force
                        and time.monotonic() < self._mcp_expires_at
                    )
                    generation = self._mcp_gen
                if fresh:
                    return
                try:
                    tools, warnings = self._build_mcp_tools()
                except Exception:
                    logger.exception("刷新 MCP 工具目录失败")
                    with self._catalog_lock:
                        self._mcp_expires_at = (
                            time.monotonic() + MCP_CATALOG_RETRY_SECONDS
                        )
                        if not self._mcp_built:
                            self._mcp_built = True
                            self._mcp_tools = {}
                            self._mcp_warnings = [
                                {
                                    "server_id": "mcp",
                                    "message": "MCP 工具目录刷新失败，稍后重试",
                                }
                            ]
                    return
                with self._catalog_lock:
                    self._mcp_tools = tools
                    self._mcp_warnings = warnings
                    self._mcp_built = True
                    if generation == self._mcp_gen:
                        self._mcp_force = False
                        self._mcp_expires_at = (
                            time.monotonic() + MCP_CATALOG_TTL_SECONDS
                        )
                    else:
                        self._mcp_expires_at = 0.0
                    self._catalog_payload = None
        finally:
            with self._catalog_lock:
                self._mcp_refreshing = False

    def _build_mcp_tools(self) -> tuple[dict[str, Any], list[dict[str, str]]]:
        manager = McpManager(
            self.get_repo().list_mcp_servers(),
            self.get_secret_box(),
            self.get_repo(),
        )
        try:
            manager.start()
            warnings = [
                {"server_id": server_id, "message": message}
                for server_id, message in manager.errors.items()
            ]
            return dict(manager.tools), warnings
        finally:
            manager.close()
