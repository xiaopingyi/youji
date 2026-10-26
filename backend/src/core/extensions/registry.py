"""扩展注册表：装配层注册，内核按需读取。"""

from __future__ import annotations

from typing import Any, Callable

from core.extensions.contracts import (
    Extension,
    ExtensionContext,
    RunExtensionContext,
)
from core.tools.types import Tool

_EXTENSIONS: dict[str, Extension] = {}


def register(extension: Extension) -> None:
    manifest = extension.manifest
    if manifest.id in _EXTENSIONS:
        return
    _EXTENSIONS[manifest.id] = extension


def unregister(extension_id: str) -> None:
    _EXTENSIONS.pop(extension_id, None)


def reset() -> None:
    """仅用于测试或内核独立启动。"""

    _EXTENSIONS.clear()


def extensions() -> tuple[Extension, ...]:
    return tuple(_EXTENSIONS.values())


def get(extension_id: str) -> Extension | None:
    return _EXTENSIONS.get(extension_id)


def enabled_ids() -> tuple[str, ...]:
    return tuple(_EXTENSIONS)


def _merge(target: dict[str, Tool], incoming: dict[str, Tool], source: str) -> None:
    for name, tool in incoming.items():
        if name in target and target[name] is not tool:
            raise ValueError(f"工具名冲突：{name}（来源：{source}）")
        target[name] = tool


def collect_tools(ctx: ExtensionContext) -> dict[str, Tool]:
    tools: dict[str, Tool] = {}
    for extension in _EXTENSIONS.values():
        _merge(tools, extension.tools(ctx), extension.manifest.id)
    return tools


def collect_run_tools(ctx: RunExtensionContext) -> dict[str, Tool]:
    tools: dict[str, Tool] = {}
    for extension in _EXTENSIONS.values():
        _merge(tools, extension.run_tools(ctx), extension.manifest.id)
    return tools


def prepare_run_settings(settings: Any, ctx: RunExtensionContext) -> Any:
    for extension in _EXTENSIONS.values():
        settings = extension.prepare_run_settings(settings, ctx)
    return settings


def _collect(
    method: str, ctx: ExtensionContext | None = None
) -> tuple[Any, ...]:
    items: list[Any] = []
    for extension in _EXTENSIONS.values():
        items.extend(getattr(extension, method)(ctx))
    return tuple(items)


def policy_providers(ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
    return _collect("policy_providers", ctx)


def context_providers(ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
    return _collect("context_providers", ctx)


def resource_providers(ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
    return _collect("resource_providers", ctx)


def risk_reviewers(ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
    return _collect("risk_reviewers", ctx)


def settings_sections() -> tuple[str, ...]:
    return _collect("settings_sections")


def routers(ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
    return _collect("routers", ctx)


def owned_routes() -> tuple[str, ...]:
    return _collect("owned_routes")


def repository_modules() -> tuple[str, ...]:
    return _collect("repository_modules")


def migration_tables() -> tuple[str, ...]:
    return _collect("migration_tables")


def schema_modules() -> tuple[str, ...]:
    modules: list[str] = []
    for extension in _EXTENSIONS.values():
        for module in extension.schema_modules():
            if module not in modules:
                modules.append(module)
    return tuple(modules)


def migrate_database(engine: Any) -> None:
    for extension in _EXTENSIONS.values():
        extension.migrate(engine)


Initializer = Callable[[], None]
_INITIALIZER: Initializer | None = None


def set_default_initializer(initializer: Initializer) -> None:
    global _INITIALIZER
    _INITIALIZER = initializer


def ensure_ready() -> None:
    if _INITIALIZER is not None:
        _INITIALIZER()
