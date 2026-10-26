"""兼容门面：实现已拆分到 ``ops_agent.settings``。

保留本模块，避免现有 ``from ops_agent.settings_service import ...`` 失效。
"""

from ops_agent.settings.common import (
    ConfigurationError,
    SettingsError,
    SettingsNotFound,
)
from ops_agent.settings.service import SettingsService

# 兼容旧模块级导出，便于脚本或测试继续引用
from ops_agent.servers import test_target
from ops_agent.ssh_config import list_hosts, resolve_alias

__all__ = [
    "SettingsService",
    "SettingsError",
    "SettingsNotFound",
    "ConfigurationError",
    "test_target",
    "list_hosts",
    "resolve_alias",
]
