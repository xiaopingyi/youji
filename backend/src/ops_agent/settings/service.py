"""配置中心服务：按业务域组合各 Mixin。"""

from __future__ import annotations

from typing import Any

from core.settings.namespaces import namespaced_settings

from ops_agent.config import Settings
from core.secret_store import SecretBox
from core.model_metadata import detect_model_capabilities
from ops_agent.settings.common import ConfigurationError
from ops_agent.settings.connections import ConnectionSettingsMixin
from ops_agent.settings.interactions import InteractionSettingsMixin
from ops_agent.settings.models import ModelSettingsMixin
from ops_agent.settings.runtime import RuntimeSettingsMixin
from ops_agent.settings.servers import ServerSettingsMixin


class SettingsService(
    ModelSettingsMixin,
    InteractionSettingsMixin,
    ServerSettingsMixin,
    ConnectionSettingsMixin,
    RuntimeSettingsMixin,
):
    def __init__(
        self,
        repo: Any,
        secret_box: SecretBox | None = None,
        capability_detector: Any = None,
        config_service: Any = None,
    ) -> None:
        self.repo = repo
        self.secret_box = secret_box or SecretBox()
        self._capability_detector = capability_detector or detect_model_capabilities
        self.config_service = config_service

    def _config(self) -> Any:
        if self.config_service is None:
            from ops_agent.settings.config_service import ConfigService

            self.config_service = ConfigService(self.repo, self.secret_box)
        return self.config_service

    def namespaces(self, base: Settings) -> dict[str, dict[str, Any]]:
        try:
            resolved = self.resolve_runtime_settings(base)
        except ConfigurationError:
            resolved = base
        return namespaced_settings(resolved)

    def resolve_operational_settings(self, base: Settings) -> Settings:
        """只解析服务器资产，不要求已配置模型。

        采集/扫描任务不需要模型；不能因为它们没有对话模型而失败。
        """
        import dataclasses

        pairs = self._resolved_targets()
        servers = [target for record, target in pairs if record.enabled]
        hosts = tuple(
            server.alias for server in servers if not server.jump_only
        )
        updates: dict[str, Any] = {}
        loader = getattr(self.repo, "get_tool_policy_snapshot", None)
        if callable(loader):
            try:
                updates["tool_policy"] = loader()
            except Exception:
                updates["tool_policy"] = None
        return dataclasses.replace(
            base,
            server_targets=tuple(servers),
            target_hosts=hosts or tuple(getattr(base, "target_hosts", ()) or ()),
            **updates,
        )
