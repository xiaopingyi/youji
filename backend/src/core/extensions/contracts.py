"""扩展包契约。

扩展包是可信任的、随应用发布的代码；运行期第三方能力走 MCP/HTTP，
不通过这里的接口加载。所有方法都有默认空实现，包只覆盖需要的部分。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol


@dataclass(frozen=True)
class ExtensionManifest:
    id: str
    version: str
    requires_core: str = ">=0.1,<2"
    settings_namespace: str = ""
    display_name: str = ""


@dataclass
class ExtensionContext:
    repo: Any = None
    embedder: Any = None
    settings: Any = None
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class RunExtensionContext:
    repo: Any = None
    settings: Any = None
    workspace: Any = None
    session: Any = None
    run: Any = None
    read_only: bool = False
    permission_mode: str = "auto"


class Extension(Protocol):
    manifest: ExtensionManifest

    def tools(self, ctx: ExtensionContext) -> dict[str, Any]: ...

    def run_tools(self, ctx: RunExtensionContext) -> dict[str, Any]: ...

    def prepare_run_settings(self, settings: Any, ctx: RunExtensionContext) -> Any: ...

    def policy_providers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]: ...

    def context_providers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]: ...

    def resource_providers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]: ...

    def risk_reviewers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]: ...

    def settings_sections(self) -> tuple[str, ...]: ...

    def settings_keys(self) -> tuple[str, ...]: ...

    def routers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]: ...

    def owned_routes(self) -> tuple[str, ...]: ...

    def repository_modules(self) -> tuple[str, ...]: ...

    def migration_tables(self) -> tuple[str, ...]: ...

    def schema_modules(self) -> tuple[str, ...]: ...

    def migrate(self, engine: Any) -> None: ...


class BaseExtension:
    manifest: ExtensionManifest

    def tools(self, ctx: ExtensionContext) -> dict[str, Any]:
        del ctx
        return {}

    def run_tools(self, ctx: RunExtensionContext) -> dict[str, Any]:
        del ctx
        return {}

    def prepare_run_settings(self, settings: Any, ctx: RunExtensionContext) -> Any:
        del ctx
        return settings

    def policy_providers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
        del ctx
        return ()

    def context_providers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
        del ctx
        return ()

    def resource_providers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
        del ctx
        return ()

    def risk_reviewers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
        del ctx
        return ()

    def settings_sections(self) -> tuple[str, ...]:
        return ()

    def settings_keys(self) -> tuple[str, ...]:
        return ()

    def routers(self, ctx: ExtensionContext | None = None) -> tuple[Any, ...]:
        del ctx
        return ()

    def owned_routes(self) -> tuple[str, ...]:
        return ()

    def repository_modules(self) -> tuple[str, ...]:
        return ()

    def migration_tables(self) -> tuple[str, ...]:
        return ()

    def schema_modules(self) -> tuple[str, ...]:
        return ()

    def migrate(self, engine: Any) -> None:
        del engine
