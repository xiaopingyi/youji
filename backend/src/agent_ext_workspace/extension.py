"""本地工作区领域包：文件浏览、读写与本地命令。

它是通用内核的第二个验证样本：不依赖服务器、SSH 或命令策略，
只通过扩展契约接入。
"""

from __future__ import annotations

from core.extensions.contracts import (
    BaseExtension,
    ExtensionContext,
    ExtensionManifest,
    RunExtensionContext,
)


class WorkspaceExtension(BaseExtension):
    manifest = ExtensionManifest(
        id="workspace",
        version="1.0",
        settings_namespace="workspace",
        display_name="本地工作区包",
    )

    def tools(self, ctx: ExtensionContext) -> dict:
        del ctx
        return {}

    def run_tools(self, ctx: RunExtensionContext) -> dict:
        if ctx.workspace is None or not getattr(ctx.workspace, "folders", None):
            return {}
        from agent_ext_workspace.tools import build_workspace_tools

        return build_workspace_tools(ctx.workspace)

    def context_providers(self, ctx: ExtensionContext | None = None) -> tuple:
        del ctx
        from agent_ext_workspace.context import WorkspaceContextProvider

        return (WorkspaceContextProvider(),)

    def settings_sections(self) -> tuple[str, ...]:
        return ("workspace",)
