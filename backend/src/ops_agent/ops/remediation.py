"""告警触发的受限自动处置。

安全约束（缺一不可）：

- 默认 ``dry_run=True``：只创建变更草稿，不自动批准；
- 必须显式关闭 dry-run 并打开 ``auto_approve`` 才会自动批准执行；
- 只允许重启类动作（服务/Docker 容器/K8s Deployment）；
- 必须绑定具体服务器、具体告警规则，并定义回滚步骤；
- 冷却时间、每小时次数、允许时段与连续失败熔断同时生效；
- 全部动作仍走统一变更中心与既有审批记录，审计记录 actor 为
  ``system:auto_remediation``。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Mapping

from core.audit import audit_actor_id
from core.policy.gate import evaluate_tool_call
from core.tools.validation import validate_arguments

from ops_agent.ops.changes import (
    create_batch_change,
    execute_change,
    load_tools,
    submit_change,
)
from ops_agent.ops.scope import project_server_ids

AUTO_ACTOR = "system:auto_remediation"
MAX_ATTEMPTS_PER_HOUR = 10
MAX_CONSECUTIVE_FAILURES = 3
REMEDIATION_SOURCE = "auto_remediation"

# 自动处置只允许“重启类”动作；文件写入/删除、扩缩容、删除资源一律
# 不能由告警自动触发。
_ALLOWED_ACTIONS: dict[str, set[str] | None] = {
    "restart_service": None,
    "docker_container_action": {"restart"},
    "k8s_rollout": {"restart"},
}


class RemediationError(RuntimeError):
    pass


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _validate_action(
    settings: Any,
    tools: dict[str, Any],
    *,
    tool_name: str,
    arguments: Mapping[str, Any],
    server_id: str,
    label: str,
) -> None:
    tool = tools.get(tool_name)
    if tool is None:
        raise RemediationError(f"{label}工具不存在：{tool_name}")
    payload = {**dict(arguments), "host": server_id}
    problems = validate_arguments(tool, payload, settings)
    if problems:
        raise RemediationError(f"{label}参数校验失败：" + "；".join(problems))
    decision = evaluate_tool_call(
        tool,
        payload,
        permission_mode="always_ask",
        settings=settings,
        unattended=False,
    )
    if decision.effect == "deny":
        raise RemediationError(f"{label}被策略拒绝：{decision.reason}")


def _validate_policy(
    repo: Any,
    settings: Any,
    *,
    workspace_id: str,
    server_id: str,
    rule_id: str | None,
    metric: str | None,
    tool_name: str,
    arguments: Mapping[str, Any],
    rollback_tool_name: str,
    rollback_arguments: Mapping[str, Any],
    verify_tool_name: str | None,
    verify_arguments: Mapping[str, Any] | None,
    dry_run: bool,
    auto_approve: bool,
) -> None:
    if repo.get_workspace(workspace_id) is None:
        raise RemediationError("项目不存在")
    if not rule_id and not metric:
        raise RemediationError("自动处置必须绑定告警规则或指标")
    if server_id not in project_server_ids(repo, workspace_id):
        raise RemediationError("服务器不在项目范围")
    if auto_approve and dry_run:
        raise RemediationError("dry-run 模式下不能打开 auto_approve")
    allowed = _ALLOWED_ACTIONS.get(tool_name)
    if tool_name not in _ALLOWED_ACTIONS:
        raise RemediationError(
            "自动处置只允许重启类动作：restart_service、docker_container_action、k8s_rollout"
        )
    if allowed is not None:
        action = str(dict(arguments).get("action") or "")
        if action not in allowed:
            raise RemediationError(f"{tool_name} 只允许 action={sorted(allowed)}")
    tools = load_tools(repo)
    _validate_action(
        settings,
        tools,
        tool_name=tool_name,
        arguments=arguments,
        server_id=server_id,
        label="执行",
    )
    _validate_action(
        settings,
        tools,
        tool_name=rollback_tool_name,
        arguments=rollback_arguments,
        server_id=server_id,
        label="回滚",
    )
    if verify_tool_name:
        tool = tools.get(verify_tool_name)
        if tool is None or not tool.read_only:
            raise RemediationError("核验工具必须是存在的只读工具")
        problems = validate_arguments(
            tool,
            {**dict(verify_arguments or {}), "host": server_id},
            settings,
        )
        if problems:
            raise RemediationError("核验参数校验失败：" + "；".join(problems))


def _within_hours(now: datetime, start: int, end: int) -> bool:
    hour = now.hour
    if start == end:
        return False
    if start < end:
        return start <= hour < end
    return hour >= start or hour < end


def _attempts_last_hour(repo: Any, policy: Any, now: datetime) -> int:
    correlation = f"auto:{policy.id}"
    since = now - timedelta(hours=1)
    count = 0
    for change in repo.list_changes(workspace_id=policy.workspace_id, limit=500):
        if change.correlation_id != correlation:
            continue
        created = change.created_at
        if created is not None and created >= since:
            count += 1
    return count


def _audit(repo: Any, policy: Any, action: str, summary: str, **metadata: Any) -> None:
    repo.record_audit(
        category="ops",
        action=f"auto_remediation.{action}",
        outcome="succeeded",
        severity="warning",
        summary=summary,
        resource_type="auto_remediation",
        resource_id=policy.id,
        metadata={
            "workspace_id": policy.workspace_id,
            "server_id": policy.server_id,
            "policy": policy.name,
            **metadata,
        },
    )


def create_policy(repo: Any, settings: Any, payload: Mapping[str, Any]) -> Any:
    workspace_id = str(payload.get("workspace_id") or "")
    server_id = str(payload.get("server_id") or "")
    name = str(payload.get("name") or "").strip()
    if not name:
        raise RemediationError("策略名称不能为空")
    tool_name = str(payload.get("tool_name") or "")
    arguments = dict(payload.get("arguments") or {})
    rollback_tool_name = str(payload.get("rollback_tool_name") or "")
    rollback_arguments = dict(payload.get("rollback_arguments") or {})
    verify_tool_name = str(payload.get("verify_tool_name") or "") or None
    verify_arguments = dict(payload.get("verify_arguments") or {})
    dry_run = bool(payload.get("dry_run", True))
    auto_approve = bool(payload.get("auto_approve", False))
    rule_id = str(payload.get("rule_id") or "") or None
    metric = str(payload.get("metric") or "") or None
    _validate_policy(
        repo,
        settings,
        workspace_id=workspace_id,
        server_id=server_id,
        rule_id=rule_id,
        metric=metric,
        tool_name=tool_name,
        arguments=arguments,
        rollback_tool_name=rollback_tool_name,
        rollback_arguments=rollback_arguments,
        verify_tool_name=verify_tool_name,
        verify_arguments=verify_arguments,
        dry_run=dry_run,
        auto_approve=auto_approve,
    )
    policy = repo.create_remediation_policy(
        workspace_id=workspace_id,
        name=name,
        enabled=bool(payload.get("enabled", True)),
        rule_id=rule_id,
        metric=metric,
        server_id=server_id,
        tool_name=tool_name,
        arguments=arguments,
        verify_tool_name=verify_tool_name,
        verify_arguments=verify_arguments,
        rollback_tool_name=rollback_tool_name,
        rollback_arguments=rollback_arguments,
        dry_run=dry_run,
        auto_approve=auto_approve,
        max_attempts_per_hour=max(
            1, min(int(payload.get("max_attempts_per_hour") or 1), MAX_ATTEMPTS_PER_HOUR)
        ),
        cooldown_minutes=max(1, min(int(payload.get("cooldown_minutes") or 30), 1440)),
        allowed_start_hour=max(0, min(int(payload.get("allowed_start_hour") or 0), 24)),
        allowed_end_hour=max(0, min(int(payload.get("allowed_end_hour") or 24), 24)),
    )
    _audit(repo, policy, "create", f"创建自动处置策略「{policy.name}」")
    return policy


def update_policy(repo: Any, settings: Any, policy_id: str, payload: Mapping[str, Any]) -> Any:
    policy = repo.get_remediation_policy(policy_id)
    if policy is None:
        raise RemediationError("自动处置策略不存在")
    fields: dict[str, Any] = {}
    for key in (
        "name",
        "rule_id",
        "metric",
        "server_id",
        "tool_name",
        "rollback_tool_name",
        "verify_tool_name",
        "enabled",
        "dry_run",
        "auto_approve",
        "max_attempts_per_hour",
        "cooldown_minutes",
        "allowed_start_hour",
        "allowed_end_hour",
    ):
        if key in payload:
            value = payload[key]
            if key in {"rule_id", "metric", "verify_tool_name"}:
                fields[key] = str(value or "") or None
            elif key in {"enabled", "dry_run", "auto_approve"}:
                fields[key] = bool(value)
            elif key in {
                "max_attempts_per_hour",
                "cooldown_minutes",
                "allowed_start_hour",
                "allowed_end_hour",
            }:
                fields[key] = int(value)
            else:
                fields[key] = str(value or "").strip()
    if "arguments" in payload:
        fields["arguments"] = dict(payload.get("arguments") or {})
    if "rollback_arguments" in payload:
        fields["rollback_arguments"] = dict(payload.get("rollback_arguments") or {})
    if "verify_arguments" in payload:
        fields["verify_arguments"] = dict(payload.get("verify_arguments") or {})
    merged = {
        "workspace_id": policy.workspace_id,
        "server_id": fields.get("server_id", policy.server_id),
        "rule_id": fields.get("rule_id", policy.rule_id),
        "metric": fields.get("metric", policy.metric),
        "tool_name": fields.get("tool_name", policy.tool_name),
        "arguments": fields.get("arguments", policy.arguments),
        "rollback_tool_name": fields.get("rollback_tool_name", policy.rollback_tool_name),
        "rollback_arguments": fields.get(
            "rollback_arguments", policy.rollback_arguments
        ),
        "verify_tool_name": fields.get("verify_tool_name", policy.verify_tool_name),
        "verify_arguments": fields.get("verify_arguments", policy.verify_arguments),
        "dry_run": fields.get("dry_run", policy.dry_run),
        "auto_approve": fields.get("auto_approve", policy.auto_approve),
    }
    _validate_policy(repo, settings, **merged)
    if "name" in fields and not fields["name"]:
        raise RemediationError("策略名称不能为空")
    if "max_attempts_per_hour" in fields:
        fields["max_attempts_per_hour"] = max(
            1, min(fields["max_attempts_per_hour"], MAX_ATTEMPTS_PER_HOUR)
        )
    if "cooldown_minutes" in fields:
        fields["cooldown_minutes"] = max(1, min(fields["cooldown_minutes"], 1440))
    for key in ("allowed_start_hour", "allowed_end_hour"):
        if key in fields:
            fields[key] = max(0, min(fields[key], 24))
    updated = repo.update_remediation_policy(policy_id, **fields)
    _audit(repo, updated, "update", f"更新自动处置策略「{updated.name}」")
    return updated


def delete_policy(repo: Any, policy_id: str) -> bool:
    policy = repo.get_remediation_policy(policy_id)
    if policy is None:
        return False
    repo.delete_remediation_policy(policy_id)
    _audit(repo, policy, "delete", f"删除自动处置策略「{policy.name}」")
    return True


def reset_policy(repo: Any, policy_id: str) -> Any:
    policy = repo.get_remediation_policy(policy_id)
    if policy is None:
        raise RemediationError("自动处置策略不存在")
    updated = repo.update_remediation_policy(
        policy_id, consecutive_failures=0, disabled_reason=None, enabled=True
    )
    _audit(repo, updated, "reset", f"重置自动处置策略「{updated.name}」熔断")
    return updated


def _policy_matches(policy: Any, *, server_id: str, alert: Any) -> bool:
    if not policy.enabled or policy.disabled_reason:
        return False
    if policy.server_id and policy.server_id != server_id:
        return False
    rule_id = getattr(alert, "rule_id", None)
    metric = getattr(alert, "metric", None)
    if policy.rule_id and policy.rule_id != rule_id:
        return False
    if policy.metric and policy.metric != metric:
        return False
    return bool(policy.rule_id or policy.metric)


def maybe_auto_remediate(
    repo: Any,
    settings: Any,
    *,
    workspace_id: str,
    server_id: str,
    alert: Any,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """在告警转为 firing 时调用；返回每条策略的处理结果。"""
    current = now or _now()
    results: list[dict[str, Any]] = []
    for policy in repo.list_remediation_policies(workspace_id=workspace_id):
        if not _policy_matches(policy, server_id=server_id, alert=alert):
            continue
        if not _within_hours(
            current, policy.allowed_start_hour, policy.allowed_end_hour
        ):
            results.append(
                {"policy_id": policy.id, "status": "skipped", "reason": "不在允许时段"}
            )
            continue
        if policy.last_triggered_at is not None:
            elapsed = current - policy.last_triggered_at
            if elapsed < timedelta(minutes=int(policy.cooldown_minutes or 30)):
                results.append(
                    {
                        "policy_id": policy.id,
                        "status": "skipped",
                        "reason": "冷却时间未到",
                    }
                )
                continue
        attempts = _attempts_last_hour(repo, policy, current)
        if attempts >= int(policy.max_attempts_per_hour or 1):
            results.append(
                {
                    "policy_id": policy.id,
                    "status": "skipped",
                    "reason": "达到每小时次数上限",
                }
            )
            continue
        try:
            change = create_batch_change(
                repo,
                settings,
                workspace_id=workspace_id,
                title=f"自动处置：{policy.name}（{server_id}）",
                tool_name=policy.tool_name,
                arguments=policy.arguments or {},
                servers=[server_id],
                summary=policy.name,
                impact="由告警触发的受限自动处置；执行前仍需通过统一变更与审批链路。",
                verify_tool_name=policy.verify_tool_name,
                verify_arguments=policy.verify_arguments or {},
                rollback_tool_name=policy.rollback_tool_name,
                rollback_arguments=policy.rollback_arguments or {},
                source=REMEDIATION_SOURCE,
                correlation_id=f"auto:{policy.id}",
                created_by=AUTO_ACTOR,
            )
        except Exception as exc:  # noqa: BLE001 - 单个策略失败不阻塞其他策略
            results.append(
                {
                    "policy_id": policy.id,
                    "status": "error",
                    "reason": f"{type(exc).__name__}: {exc}",
                }
            )
            continue

        repo.update_remediation_policy(
            policy.id, last_triggered_at=current, last_change_id=change.id
        )
        if policy.dry_run or not policy.auto_approve:
            _audit(
                repo,
                policy,
                "draft",
                f"自动处置策略「{policy.name}」创建变更草稿（dry-run）",
                change_id=change.id,
            )
            results.append(
                {
                    "policy_id": policy.id,
                    "status": "draft",
                    "change_id": change.id,
                    "reason": "dry-run 或未开启自动批准，等待人工审批",
                }
            )
            continue

        try:
            submit_change(repo, settings, change.id)
            for step in repo.list_change_steps(change.id, kind="forward"):
                if step.approval_id:
                    repo.decide_approval(
                        step.approval_id,
                        decision="approved",
                        decided_by=AUTO_ACTOR,
                    )
            executed = execute_change(repo, settings, change.id)
        except Exception as exc:  # noqa: BLE001 - 自动处置失败要熔断
            executed = repo.get_change(change.id)
            failures = int(policy.consecutive_failures or 0) + 1
            fields: dict[str, Any] = {"consecutive_failures": failures}
            if failures >= MAX_CONSECUTIVE_FAILURES:
                fields["enabled"] = False
                fields["disabled_reason"] = (
                    f"连续 {failures} 次自动处置失败，已熔断，需人工重置"
                )
            repo.update_remediation_policy(policy.id, **fields)
            _audit(
                repo,
                policy,
                "failed",
                f"自动处置策略「{policy.name}」执行异常",
                change_id=change.id,
                error=f"{type(exc).__name__}: {exc}",
            )
            results.append(
                {
                    "policy_id": policy.id,
                    "status": "error",
                    "change_id": change.id,
                    "reason": f"{type(exc).__name__}: {exc}",
                }
            )
            continue

        status = getattr(executed, "status", "failed")
        if status == "succeeded":
            repo.update_remediation_policy(policy.id, consecutive_failures=0)
        else:
            failures = int(policy.consecutive_failures or 0) + 1
            fields = {"consecutive_failures": failures}
            if failures >= MAX_CONSECUTIVE_FAILURES:
                fields["enabled"] = False
                fields["disabled_reason"] = (
                    f"连续 {failures} 次自动处置失败，已熔断，需人工重置"
                )
            repo.update_remediation_policy(policy.id, **fields)
        _audit(
            repo,
            policy,
            "execute",
            f"自动处置策略「{policy.name}」执行完成：{status}",
            change_id=change.id,
            status=status,
        )
        results.append(
            {
                "policy_id": policy.id,
                "status": status,
                "change_id": change.id,
            }
        )
    return results
