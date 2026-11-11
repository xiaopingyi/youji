"""运维策略提供者：把命令策略包装成内核可组合的 PolicyVerdict。"""

from __future__ import annotations

import dataclasses
from typing import Any, Mapping

from core.run_context import CURRENT_RUN_ID

from core.policy.contracts import (
    BasePolicyProvider,
    PolicyContext,
    PolicyVerdict,
)

from ops_agent.command_policy import POLICY_TOOLS, evaluate_tool_policy
from ops_agent.shell_policy import (
    command_outside_roots,
    suggested_root,
)
from ops_agent.tool_policy import apply_tool_policy, find_tool_policy

RUN_COMMAND_TOOL = "run_command"
RUN_SHELL_TOOL = "run_shell"


def _approval_fields(policy: Any, permission_mode: str) -> dict[str, Any]:
    return {
        "revision": policy.policy_revision,
        "parser_version": policy.parser_version,
        "fingerprint": policy.fingerprint,
        "normalized_command": policy.normalized_command,
        "parser_status": policy.parser_status,
        "rules": [item.as_dict() for item in policy.matched_rules],
        "decision": policy.as_event(),
        "target_address": policy.target_address,
        "mode": permission_mode,
        "lease_eligible": policy.lease_eligible,
        "tool_policy": policy.metadata.get("tool_policy"),
    }


def _verdict(policy: Any, permission_mode: str) -> PolicyVerdict:
    event = policy.as_event()
    return PolicyVerdict(
        effect=policy.effect,
        code=policy.code,
        reason=policy.reason,
        metadata={"policy": event},
        rule_ids=tuple(item.rule_id for item in policy.matched_rules),
        details={
            "policy": event,
            "parser_status": policy.parser_status,
            "matched_rule_names": [
                item.rule_name for item in policy.matched_rules
            ],
            "approval_fields": _approval_fields(policy, permission_mode),
            "target_address": policy.target_address,
            "lease_eligible": policy.lease_eligible,
        },
    )


def _path_verdict(
    policy: Any,
    permission_mode: str,
    *,
    host: str | None,
    command: str,
    outside: list[str],
) -> PolicyVerdict:
    suggested: list[str] = []
    for path in outside:
        root = suggested_root(command, path)
        if root and root != "/" and root not in suggested:
            suggested.append(root)
    event = {
        **policy.as_event(),
        "outside_paths": outside,
        "suggested_roots": suggested,
        "target_host": host,
    }
    reason = (
        f"命令访问了 {host or '目标主机'} 未配置的可读目录："
        + "、".join(outside)
        + "；批准后仅本次运行放行，可勾选记住目录"
    )
    if policy.effect == "allow":
        event.update(
            {
                "decision": "ask",
                "code": "path_outside_roots",
                "reason": reason,
            }
        )
    details = {
        "policy": event,
        "parser_status": policy.parser_status,
        "matched_rule_names": [
            item.rule_name for item in policy.matched_rules
        ],
        "approval_fields": {
            **_approval_fields(policy, permission_mode),
            "decision": event,
            "code": event.get("code") or policy.code,
            "outside_paths": outside,
            "suggested_roots": suggested,
            "target_host": host,
        },
        "target_address": policy.target_address,
        "lease_eligible": False,
        "outside_paths": outside,
        "suggested_roots": suggested,
        "target_host": host,
    }
    return PolicyVerdict(
        effect="ask",
        code=str(event.get("code") or "path_outside_roots"),
        reason=str(event.get("reason") or reason),
        metadata={
            "policy": event,
            "outside_paths": outside,
            "suggested_roots": suggested,
            "target_host": host,
        },
        rule_ids=tuple(item.rule_id for item in policy.matched_rules),
        details=details,
    )


class OpsPolicyProvider(BasePolicyProvider):
    def handles(self, tool: Any) -> bool:
        return tool.name in POLICY_TOOLS

    def decide(
        self, tool: Any, arguments: Mapping[str, Any], ctx: PolicyContext
    ) -> PolicyVerdict | None:
        settings = ctx.settings
        if settings is None:
            if tool.name in {RUN_COMMAND_TOOL, RUN_SHELL_TOOL}:
                return PolicyVerdict(
                    effect="ask",
                    code="command_policy_missing",
                    reason="命令策略未加载，保守要求审批",
                )
            return None

        host = str(arguments.get("host") or "") or None
        command = str(arguments.get("command") or "")
        outside: list[str] = []
        if tool.name == RUN_COMMAND_TOOL:
            try:
                outside = command_outside_roots(command, settings, host)
            except ValueError as exc:
                return PolicyVerdict(
                    effect="deny", code="invalid_command", reason=str(exc)
                )

        policy = evaluate_tool_policy(
            tool.name,
            arguments,
            settings=settings,
            mode=ctx.permission_mode,
            unattended=ctx.unattended,
        )
        if policy is None:
            if tool.name in {RUN_COMMAND_TOOL, RUN_SHELL_TOOL}:
                return PolicyVerdict(
                    effect="ask",
                    code="command_policy_missing",
                    reason="命令策略未加载，保守要求审批",
                )
            return None
        policy = apply_tool_policy(
            policy, find_tool_policy(settings, tool.name)
        )
        if (
            tool.name == RUN_SHELL_TOOL
            and policy.effect == "ask"
            and policy.code == "policy_unresolved"
        ):
            from ops_agent.ops import trusted_scripts

            scripts: list[str] = []
            single = trusted_scripts.trusted_script_path(command)
            if single:
                scripts = [single]
            else:
                scripts = trusted_scripts.trusted_compound_paths(command) or []
            if scripts and all(
                trusted_scripts.is_trusted(CURRENT_RUN_ID.get(), host, path)
                for path in scripts
            ):
                policy = dataclasses.replace(
                    policy,
                    effect="allow",
                    code="trusted_script",
                    reason=f"执行本会话内已审批写入的脚本：{scripts[-1]}",
                )
        verdict = _verdict(policy, ctx.permission_mode)
        if policy.effect == "deny":
            return verdict
        if outside:
            return _path_verdict(
                policy,
                ctx.permission_mode,
                host=host,
                command=command,
                outside=outside,
            )
        return verdict

    def can_revalidate(self, ctx: PolicyContext) -> bool:
        return callable(getattr(ctx.repo, "get_command_policy_snapshot", None))

    def revalidate(
        self, tool: Any, arguments: Mapping[str, Any], ctx: PolicyContext
    ) -> PolicyVerdict | None:
        if not self.can_revalidate(ctx):
            return None
        snapshot = ctx.repo.get_command_policy_snapshot()
        policy = evaluate_tool_policy(
            tool.name,
            arguments,
            settings=ctx.settings,
            mode=ctx.permission_mode,
            unattended=ctx.unattended,
            snapshot=snapshot,
        )
        if policy is None:
            return None
        load_tool_policy = getattr(ctx.repo, "get_tool_policy_snapshot", None)
        tool_snapshot = load_tool_policy() if callable(load_tool_policy) else None
        from ops_agent.tool_policy import tool_policy_snapshot

        policy = apply_tool_policy(
            policy, tool_policy_snapshot(tool_snapshot).get(tool.name)
        )
        return _verdict(policy, ctx.permission_mode)


class OpsRiskReviewer:
    def review(
        self,
        *,
        client: Any,
        settings: Any,
        tool: str,
        arguments: Mapping[str, Any],
        parser_status: str,
        mode: str,
        matched_rules: list[str],
        repo: Any | None = None,
        workspace_id: str | None = None,
    ) -> dict[str, Any] | None:
        from ops_agent.risk_review import review_command

        host = str(arguments.get("host") or "") or None
        history: list[Mapping[str, Any]] = []
        loader = getattr(repo, "recent_command_history", None) if repo else None
        if callable(loader):
            try:
                history = list(
                    loader(host, limit=6, workspace_id=workspace_id)
                )
            except Exception:
                history = []
        return review_command(
            client=client,
            settings=settings,
            tool=tool,
            host=host,
            command=str(arguments.get("command") or ""),
            parser_status=parser_status,
            mode=mode,
            matched_rules=list(matched_rules or []),
            history=history,
        )
