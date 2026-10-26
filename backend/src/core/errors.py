"""内核通用异常类型。"""

from __future__ import annotations


class SettingsError(ValueError):
    pass


class SettingsNotFound(SettingsError):
    pass


class ConfigurationError(RuntimeError):
    pass
