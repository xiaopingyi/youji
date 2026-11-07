"""运维上下文与资源：服务器别名、允许目录与记忆环境。"""

from __future__ import annotations

from typing import Any, Mapping, Sequence

from core.context.contracts import BaseContextProvider, PromptSection
from core.resources.contracts import BaseResourceProvider, BindingError


class OpsContextProvider(BaseContextProvider):
    def sections(
        self,
        settings: Any,
        *,
        workspace: Any = None,
        session: Any = None,
    ) -> Sequence[PromptSection]:
        del workspace, session
        if settings is None:
            return ()
        sections: list[PromptSection] = []
        hosts = tuple(getattr(settings, "target_hosts", ()) or ())
        if hosts:
            sections.append(
                PromptSection(
                    "\n\n当前授权的服务器别名："
                    + "、".join(hosts)
                    + "。调用服务器工具时必须使用这些别名，不要猜测主机名。",
                    priority=30,
                )
            )
        roots = tuple(getattr(settings, "command_allowed_roots", ()) or ())
        per_server = [
            (target.alias, tuple(getattr(target, "read_roots", ()) or ()))
            for target in (getattr(settings, "server_targets", ()) or ())
        ]
        scoped = [f"{alias}：{'、'.join(items)}" for alias, items in per_server if items]
        if scoped:
            sections.append(
                PromptSection(
                    "run_command 按服务器授权的可读目录："
                    + "；".join(scoped)
                    + "（未单独配置的服务器沿用 "
                    + "、".join(roots or ("/opt", "/var/log", "/srv"))
                    + "）。目录外的路径会进入人工审批，批准后仅本次运行放行。",
                    priority=31,
                )
            )
        elif roots:
            sections.append(
                PromptSection(
                    "run_command 允许访问的目录："
                    + "、".join(roots)
                    + "；其他路径会进入人工审批。",
                    priority=31,
                )
            )
        return tuple(sections)


class OpsResourceProvider(BaseResourceProvider):
    def validate_binding(
        self, settings: Any, arguments: Mapping[str, Any]
    ) -> BindingError | None:
        host = arguments.get("host")
        if (
            settings is not None
            and isinstance(host, str)
            and host
            and host not in tuple(getattr(settings, "target_hosts", ()) or ())
        ):
            return ("host_not_allowed", f"主机 {host} 不在授权列表")
        return None

    def memory_environments(self, settings: Any, session: Any) -> Sequence[str]:
        environments = list(getattr(settings, "target_hosts", ()) or ())
        alias = getattr(session, "project_alias", None) if session is not None else None
        if alias and alias not in environments:
            environments.append(alias)
        return tuple(environments)
