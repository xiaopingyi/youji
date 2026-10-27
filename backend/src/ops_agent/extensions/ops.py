"""运维领域包：服务器、连接、命令策略与运维工具。"""

from __future__ import annotations

from core.extensions.contracts import (
    BaseExtension,
    ExtensionContext,
    ExtensionManifest,
    RunExtensionContext,
)


class OpsExtension(BaseExtension):
    manifest = ExtensionManifest(
        id="ops",
        version="1.0",
        settings_namespace="ops",
        display_name="运维领域包",
    )

    def tools(self, ctx: ExtensionContext) -> dict:
        from ops_agent.tools import build_ops_tools

        return build_ops_tools(repo=ctx.repo)

    def run_tools(self, ctx: RunExtensionContext) -> dict:
        if ctx.permission_mode != "full" or ctx.read_only:
            return {}
        from ops_agent.tools import RUN_SHELL_TOOL, build_run_shell_tool

        return {RUN_SHELL_TOOL: build_run_shell_tool()}

    def prepare_run_settings(self, settings, ctx: RunExtensionContext):
        import dataclasses

        updates: dict[str, object] = {}
        load_policy = getattr(ctx.repo, "get_command_policy_snapshot", None)
        if callable(load_policy):
            try:
                updates["command_policy"] = load_policy()
            except Exception:
                updates["command_policy"] = None
        load_tool_policy = getattr(ctx.repo, "get_tool_policy_snapshot", None)
        if callable(load_tool_policy):
            try:
                updates["tool_policy"] = load_tool_policy()
            except Exception:
                updates["tool_policy"] = None
        if not updates:
            return settings
        return dataclasses.replace(settings, **updates)

    def context_providers(self, ctx: ExtensionContext | None = None) -> tuple:
        del ctx
        from ops_agent.extensions.ops_context import OpsContextProvider

        return (OpsContextProvider(),)

    def resource_providers(self, ctx: ExtensionContext | None = None) -> tuple:
        del ctx
        from ops_agent.extensions.ops_context import OpsResourceProvider

        return (OpsResourceProvider(),)

    def policy_providers(self, ctx: ExtensionContext | None = None) -> tuple:
        del ctx
        from ops_agent.extensions.ops_policy import OpsPolicyProvider

        return (OpsPolicyProvider(),)

    def risk_reviewers(self, ctx: ExtensionContext | None = None) -> tuple:
        del ctx
        from ops_agent.extensions.ops_policy import OpsRiskReviewer

        return (OpsRiskReviewer(),)

    def settings_sections(self) -> tuple[str, ...]:
        return (
            "servers",
            "connections",
            "interactions",
            "command_policy",
            "otp",
        )

    def settings_keys(self) -> tuple[str, ...]:
        return (
            "target_hosts",
            "restartable_services",
            "command_allowed_roots",
            "server_targets",
            "command_policy",
            "ssh_auth_sock",
        )

    def routers(self, ctx: ExtensionContext | None = None) -> tuple:
        if ctx is None or "deps" not in ctx.extra:
            return ()
        from ops_agent.api_routers.otp import build_otp_router

        return (build_otp_router(ctx.extra["deps"]),)

    def owned_routes(self) -> tuple[str, ...]:
        return (
            "/api/settings/servers",
            "/api/settings/ssh-config",
            "/api/settings/access-nodes",
            "/api/settings/connection-groups",
            "/api/settings/connections",
            "/api/settings/interaction-profiles",
            "/api/settings/interaction-recordings",
            "/api/settings/command-policy",
            "/api/settings/otp-credentials",
            "/api/ops",
        )

    def repository_modules(self) -> tuple[str, ...]:
        return (
            "ops_agent.repositories.command_policy",
            "ops_agent.repositories.otp",
        )

    def migration_tables(self) -> tuple[str, ...]:
        return (
            "server_targets",
            "access_nodes",
            "interaction_profiles",
            "connection_links",
            "command_policy_rules",
            "otp_credentials",
        )

    def schema_modules(self) -> tuple[str, ...]:
        return ("ops_agent.db.models",)

    def migrate(self, engine) -> None:
        from ops_agent.db.migrations import migrate

        migrate(engine)
