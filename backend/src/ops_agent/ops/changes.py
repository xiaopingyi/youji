"""统一变更中心：变更计划、分步审批、串行执行、核验与回滚。

变更记录不新建第二套审批表：每个可执行步骤复用现有 ``Approval``，
通过 ``ops/actions`` 的锚点运行创建审批，并在执行时复用内核的
参数绑定、重放保护与执行权认领。

状态机（与设计文档一致）：

draft → awaiting_approval → executing → verifying → succeeded
                                          ↘ failed / executing_unknown
                                          ↘ rollback_required
rollback_required → awaiting_rollback_approval → rolling_back
                  → rollback_verified / failed
"""

from __future__ import annotations

import hashlib
import json
from typing import Any, Mapping

from core.audit import audit_actor_id
from core.policy.gate import evaluate_tool_call
from core.policy.risk import (
    normalize_risk_level,
    policy_risk_level,
    risk_rank,
)
from core.shell_safety import dangerous_command_reason
from core.tools.validation import validate_arguments

from ops_agent.command_policy import SHELL_TOOLS
from ops_agent.ops.actions import execute_manual_action, request_manual_action
from ops_agent.ops.scope import project_server_ids

CHANGE_STATUSES = (
    "draft",
    "awaiting_approval",
    "executing",
    "verifying",
    "succeeded",
    "failed",
    "executing_unknown",
    "rollback_required",
    "awaiting_rollback_approval",
    "rolling_back",
    "rollback_verified",
    "cancelled",
)
EDITABLE_STATUSES = ("draft", "awaiting_approval")
EXECUTABLE_STATUSES = ("awaiting_approval",)
ROLLBACK_REQUEST_STATUSES = ("rollback_required", "failed", "executing_unknown")
STEP_KINDS = ("forward", "verify", "rollback")
MAX_STEPS = 20
RESULT_LIMIT = 4000
# 这些错误码表示操作没有执行，其余失败（尤其写操作的 runner 异常）
# 都可能已经产生副作用，需要按 unknown 处理。
_NOT_EXECUTED_CODES = frozenset(
    {
        "approval_mismatch",
        "approval_rejected",
        "approval_expired",
        "policy_changed",
        "policy_rules_changed",
        "mode_changed",
    }
)


class ChangeError(RuntimeError):
    pass


def load_tools(repo: Any) -> dict[str, Any]:
    """返回当前可用的运维工具目录；测试可替换此函数。"""
    from ops_agent.tools import RUN_SHELL_TOOL, build_ops_tools, build_run_shell_tool

    tools = build_ops_tools(repo=repo)
    # run_shell 只在完全访问模式的下一次运行里注册；变更计划是逐台审批后执行，
    # 这里显式并入，让批量部署脚本能进入计划。
    tools.setdefault(RUN_SHELL_TOOL, build_run_shell_tool())
    return tools


def _digest(payload: Any) -> str:
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str).encode(
            "utf-8"
        )
    ).hexdigest()


def _truncate(value: str | None) -> str | None:
    if value is None:
        return None
    text = str(value)
    return text if len(text) <= RESULT_LIMIT else text[:RESULT_LIMIT] + "…（已截断）"


def _decision_risk(tool: Any, arguments: Mapping[str, Any], decision: Any) -> str:
    command = arguments.get("command")
    dangerous = bool(
        tool.name in SHELL_TOOLS
        and isinstance(command, str)
        and dangerous_command_reason(command) is not None
    )
    level = policy_risk_level(
        effect=decision.effect,
        code=decision.code,
        dangerous=dangerous,
        parser_status=str(decision.metadata.get("parser_status") or ""),
    )
    if tool.destructive and risk_rank(level) < risk_rank("high"):
        level = "high"
    return normalize_risk_level(level)


def _validate_steps(
    repo: Any,
    settings: Any,
    tools: dict[str, Any],
    workspace_id: str,
    raw_steps: list[Mapping[str, Any]],
) -> tuple[list[dict[str, Any]], str, int | None]:
    if not raw_steps:
        raise ChangeError("变更计划至少需要一个步骤")
    if len(raw_steps) > MAX_STEPS:
        raise ChangeError(f"变更步骤不能超过 {MAX_STEPS} 个")
    allowed_hosts = set(project_server_ids(repo, workspace_id))
    steps: list[dict[str, Any]] = []
    risk = "none"
    forward_count = 0
    for sequence, item in enumerate(raw_steps, start=1):
        kind = str(item.get("kind") or "forward")
        if kind not in STEP_KINDS:
            raise ChangeError(f"未知的步骤类型：{kind}")
        tool_name = str(item.get("tool_name") or "").strip()
        tool = tools.get(tool_name)
        if tool is None:
            raise ChangeError(f"步骤 {sequence} 的工具不存在：{tool_name}")
        arguments = dict(item.get("arguments") or {})
        problems = validate_arguments(tool, arguments, settings)
        if problems:
            raise ChangeError(
                f"步骤 {sequence} 参数校验失败：" + "；".join(problems)
            )
        host = arguments.get("host")
        host_value = str(host) if host else None
        if host_value and host_value not in allowed_hosts:
            raise ChangeError(f"步骤 {sequence} 的主机不在项目范围：{host_value}")
        if kind == "verify":
            if not tool.read_only:
                raise ChangeError(f"步骤 {sequence} 的核验工具必须只读：{tool_name}")
            step_status = "pending"
        else:
            forward_count += 1
            if not tool.requires_approval and not tool.destructive:
                raise ChangeError(
                    f"步骤 {sequence} 的工具不产生外部变更：{tool_name}"
                )
            # 变更步骤在执行前一定会逐台人工审批；这里用 full 评估，
            # 让 run_shell 这类“完全访问”工具也能进入计划。
            # 直接对话调用仍受当前权限模式限制。
            decision = evaluate_tool_call(
                tool,
                arguments,
                permission_mode="full",
                settings=settings,
                unattended=False,
            )
            if decision.effect == "deny":
                raise ChangeError(
                    f"步骤 {sequence} 被策略拒绝：{decision.reason}"
                )
            level = _decision_risk(tool, arguments, decision)
            if risk_rank(level) > risk_rank(risk):
                risk = level
            step_status = "pending"
        summary = str(item.get("summary") or "").strip() or (
            f"{tool.name} {json.dumps(arguments, ensure_ascii=False)}"
        )
        steps.append(
            {
                "sequence": sequence,
                "kind": kind,
                "tool_name": tool_name,
                "arguments": arguments,
                "summary": summary,
                "host": host_value,
                "status": step_status,
                "read_only": bool(tool.read_only),
            }
        )
    if forward_count == 0:
        raise ChangeError("变更计划至少需要一个可执行步骤")
    revision = None
    policy = getattr(settings, "command_policy", None)
    if isinstance(policy, Mapping):
        revision = policy.get("revision")
    return steps, risk, revision


def create_change(
    repo: Any,
    settings: Any,
    *,
    workspace_id: str,
    title: str,
    steps: list[Mapping[str, Any]],
    summary: str | None = None,
    source: str = "manual",
    impact: str | None = None,
    correlation_id: str | None = None,
    created_by: str | None = None,
) -> Any:
    if not str(title or "").strip():
        raise ChangeError("变更标题不能为空")
    if repo.get_workspace(workspace_id) is None:
        raise ChangeError("项目不存在")
    tools = load_tools(repo)
    prepared, risk, revision = _validate_steps(
        repo, settings, tools, workspace_id, steps
    )
    return repo.create_change(
        workspace_id=workspace_id,
        title=str(title).strip(),
        summary=(summary or "").strip() or None,
        source=str(source or "manual"),
        risk_level=risk,
        impact=(impact or "").strip() or None,
        policy_revision=revision,
        correlation_id=correlation_id,
        created_by=created_by or audit_actor_id(),
        steps=prepared,
    )


def create_batch_change(
    repo: Any,
    settings: Any,
    *,
    workspace_id: str,
    title: str,
    tool_name: str,
    arguments: Mapping[str, Any],
    servers: list[str],
    summary: str | None = None,
    impact: str | None = None,
    verify_tool_name: str | None = None,
    verify_arguments: Mapping[str, Any] | None = None,
    rollback_tool_name: str | None = None,
    rollback_arguments: Mapping[str, Any] | None = None,
    source: str = "manual",
    correlation_id: str | None = None,
    created_by: str | None = None,
) -> Any:
    """多主机批量变更：每台服务器生成一组串行步骤。

    服务器顺序即执行顺序；重复别名只保留一次。每台服务器可选附带
    一个只读核验步骤和一个回滚步骤。
    """
    ordered: list[str] = []
    for item in servers:
        value = str(item or "").strip()
        if value and value not in ordered:
            ordered.append(value)
    if not ordered:
        raise ChangeError("批量变更至少需要一台服务器")
    if len(ordered) > MAX_STEPS:
        raise ChangeError(f"批量变更的服务器不能超过 {MAX_STEPS} 台")
    steps: list[dict[str, Any]] = []
    for server in ordered:
        steps.append(
            {
                "kind": "forward",
                "tool_name": tool_name,
                "arguments": {**dict(arguments), "host": server},
                "summary": f"{server}：{summary or tool_name}",
            }
        )
        if verify_tool_name:
            steps.append(
                {
                    "kind": "verify",
                    "tool_name": verify_tool_name,
                    "arguments": {**dict(verify_arguments or {}), "host": server},
                    "summary": f"{server}：核验 {verify_tool_name}",
                }
            )
        if rollback_tool_name:
            steps.append(
                {
                    "kind": "rollback",
                    "tool_name": rollback_tool_name,
                    "arguments": {**dict(rollback_arguments or {}), "host": server},
                    "summary": f"{server}：回滚 {rollback_tool_name}",
                }
            )
    return create_change(
        repo,
        settings,
        workspace_id=workspace_id,
        title=title,
        summary=summary,
        impact=impact,
        source=source,
        correlation_id=correlation_id,
        created_by=created_by,
        steps=steps,
    )


def update_change(
    repo: Any,
    settings: Any,
    change_id: str,
    *,
    title: str | None = None,
    summary: str | None = None,
    impact: str | None = None,
    steps: list[Mapping[str, Any]] | None = None,
) -> Any:
    change = repo.get_change(change_id)
    if change is None:
        raise ChangeError("变更不存在")
    if change.status not in EDITABLE_STATUSES:
        raise ChangeError("当前状态不允许修改变更")
    if steps is not None:
        tools = load_tools(repo)
        prepared, risk, revision = _validate_steps(
            repo, settings, tools, change.workspace_id, steps
        )
        existing = repo.list_change_steps(change_id)
        for item in existing:
            repo.delete_change_step(item.id)
        for item in prepared:
            repo.create_change_step(change_id, **item)
        repo.update_change(
            change_id, risk_level=risk, policy_revision=revision
        )
    fields: dict[str, Any] = {}
    if title is not None:
        if not str(title).strip():
            raise ChangeError("变更标题不能为空")
        fields["title"] = str(title).strip()
    if summary is not None:
        fields["summary"] = str(summary).strip() or None
    if impact is not None:
        fields["impact"] = str(impact).strip() or None
    if fields:
        repo.update_change(change_id, **fields)
    return repo.get_change(change_id)


def _approval_state(repo: Any, step: Any) -> str:
    if not step.approval_id:
        return "pending"
    approval = repo.get_approval(step.approval_id)
    if approval is None:
        return "rejected"
    if approval.status == "approved":
        return "approved"
    if approval.status in {"rejected", "expired", "cancelled"}:
        return "rejected"
    if repo.is_approval_expired(approval.id):
        return "rejected"
    return "awaiting_approval"


def submit_change(repo: Any, settings: Any, change_id: str) -> Any:
    change = repo.get_change(change_id)
    if change is None:
        raise ChangeError("变更不存在")
    if change.status != "draft":
        raise ChangeError("只有草稿变更可以提交审批")
    steps = repo.list_change_steps(change_id)
    tools = load_tools(repo)
    pending = [item for item in steps if item.kind in {"forward", "rollback"}]
    if not pending:
        raise ChangeError("变更没有可执行步骤")
    for step in pending:
        tool = tools.get(step.tool_name)
        if tool is None:
            raise ChangeError(f"工具不存在：{step.tool_name}")
        try:
            approval = request_manual_action(
                repo,
                settings,
                tool=tool,
                arguments=dict(step.arguments or {}),
                summary=f"变更「{change.title}」步骤 {step.sequence}：{step.summary}",
                policy={
                    "change_id": change.id,
                    "change_step_id": step.id,
                    "arguments_digest": _digest(step.arguments or {}),
                },
                permission_mode="full",
            )
        except PermissionError as exc:
            raise ChangeError(f"步骤 {step.sequence} 被策略拒绝：{exc}") from exc
        repo.update_change_step(
            step.id, approval_id=approval.id, status="awaiting_approval"
        )
    return repo.update_change(change_id, status="awaiting_approval")


def cancel_change(repo: Any, change_id: str) -> Any:
    change = repo.get_change(change_id)
    if change is None:
        raise ChangeError("变更不存在")
    if change.status not in EDITABLE_STATUSES:
        raise ChangeError("当前状态不允许取消变更")
    for step in repo.list_change_steps(change_id):
        if step.approval_id:
            approval = repo.get_approval(step.approval_id)
            if approval is not None and approval.status == "pending":
                repo.decide_approval(
                    approval.id, decision="rejected", decided_by="change_cancelled"
                )
        if step.status in {"pending", "awaiting_approval"}:
            repo.update_change_step(step.id, status="skipped")
    return repo.update_change(change_id, status="cancelled")


def _preflight(repo: Any, steps: list[Any]) -> tuple[list[Any], list[Any]]:
    """返回 (已批准步骤, 被拒绝步骤)；有仍在等待的审批时报错。"""
    approved: list[Any] = []
    rejected: list[Any] = []
    waiting = False
    for step in steps:
        state = _approval_state(repo, step)
        if state == "approved":
            repo.update_change_step(step.id, status="approved")
            approved.append(step)
        elif state == "rejected":
            repo.update_change_step(
                step.id, status="rejected", error="审批被拒绝或已过期"
            )
            rejected.append(step)
        else:
            waiting = True
    if waiting and not rejected:
        raise ChangeError("还有步骤未完成审批")
    return approved, rejected


def _run_steps(
    repo: Any,
    settings: Any,
    steps: list[Any],
    *,
    tools: dict[str, Any],
) -> tuple[bool, bool]:
    """串行执行步骤，返回 (全部成功, 是否出现未知状态)。"""
    unknown = False
    for index, step in enumerate(steps):
        tool = tools.get(step.tool_name)
        if tool is None:
            repo.update_change_step(
                step.id, status="failed", error="工具不存在"
            )
            return False, unknown
        repo.update_change_step(step.id, status="executing", started_at=_now())
        try:
            result = execute_manual_action(
                repo, settings, approval_id=step.approval_id, tool=tool
            )
        except Exception as exc:  # noqa: BLE001 - 未知状态要显式记录
            message = str(exc)[:800] or exc.__class__.__name__
            state = "unknown" if tool.destructive else "failed"
            unknown = unknown or state == "unknown"
            repo.update_change_step(
                step.id, status=state, error=message, finished_at=_now()
            )
            for later in steps[index + 1 :]:
                repo.update_change_step(later.id, status="skipped")
            return False, unknown
        if not result.ok:
            # 内核把 runner 异常转成 failed 结果；对写操作而言，"执行失败"
            # 仍可能已经产生副作用，因此标为 unknown，禁止盲目重试。
            unknown_state = bool(
                tool.destructive
                and result.error_code not in _NOT_EXECUTED_CODES
            )
            unknown = unknown or unknown_state
            repo.update_change_step(
                step.id,
                status="unknown" if unknown_state else "failed",
                result_content=_truncate(result.content),
                error=_truncate(result.content),
                finished_at=_now(),
            )
            for later in steps[index + 1 :]:
                repo.update_change_step(later.id, status="skipped")
            return False, unknown
        repo.update_change_step(
            step.id,
            status="succeeded",
            result_content=_truncate(result.content),
            finished_at=_now(),
        )
    return True, unknown


def _run_verification(
    repo: Any, settings: Any, steps: list[Any], tools: dict[str, Any]
) -> bool:
    ok = True
    for step in steps:
        tool = tools.get(step.tool_name)
        if tool is None or not tool.read_only:
            repo.update_change_step(
                step.id, status="failed", error="核验工具不可用或不是只读"
            )
            ok = False
            continue
        repo.update_change_step(step.id, status="executing", started_at=_now())
        try:
            decision = evaluate_tool_call(
                tool,
                dict(step.arguments or {}),
                permission_mode="auto",
                settings=settings,
                unattended=False,
            )
            if decision.effect != "allow":
                raise ChangeError(f"核验被策略阻止：{decision.reason}")
            content = tool.runner(dict(step.arguments or {}), settings)
        except Exception as exc:  # noqa: BLE001 - 核验失败单独记录
            repo.update_change_step(
                step.id,
                status="failed",
                error=_truncate(str(exc)) or exc.__class__.__name__,
                finished_at=_now(),
            )
            ok = False
            continue
        repo.update_change_step(
            step.id,
            status="succeeded",
            result_content=_truncate(str(content)),
            finished_at=_now(),
        )
    return ok


def execute_change(repo: Any, settings: Any, change_id: str) -> Any:
    change = repo.get_change(change_id)
    if change is None:
        raise ChangeError("变更不存在")
    if change.status not in EXECUTABLE_STATUSES:
        raise ChangeError(f"当前状态不允许执行：{change.status}")
    forward = repo.list_change_steps(change_id, kind="forward")
    approved, rejected = _preflight(repo, forward)
    if rejected:
        rejected_ids = {item.id for item in rejected}
        for step in forward:
            if step.id not in rejected_ids and step.status == "awaiting_approval":
                repo.update_change_step(step.id, status="skipped")
        return repo.update_change(
            change_id,
            status="failed",
            error="存在被拒绝或已过期的审批，未执行",
            finished_at=_now(),
        )
    if not approved:
        raise ChangeError("没有可执行的已批准步骤")
    tools = load_tools(repo)
    repo.update_change(change_id, status="executing", started_at=_now())
    succeeded, unknown = _run_steps(repo, settings, approved, tools=tools)
    if not succeeded:
        return repo.update_change(
            change_id,
            status="executing_unknown" if unknown else "failed",
            error="步骤执行失败，后续步骤已跳过",
            finished_at=_now(),
        )
    verify_steps = repo.list_change_steps(change_id, kind="verify")
    if verify_steps:
        repo.update_change(change_id, status="verifying")
        verified = _run_verification(repo, settings, verify_steps, tools)
        if not verified:
            rollback = repo.list_change_steps(change_id, kind="rollback")
            return repo.update_change(
                change_id,
                status="rollback_required" if rollback else "failed",
                error="执行完成但核验失败；核验失败不等于未执行",
                finished_at=_now(),
            )
    return repo.update_change(
        change_id, status="succeeded", error=None, finished_at=_now()
    )


def request_rollback(repo: Any, settings: Any, change_id: str) -> Any:
    change = repo.get_change(change_id)
    if change is None:
        raise ChangeError("变更不存在")
    if change.status not in ROLLBACK_REQUEST_STATUSES:
        raise ChangeError(f"当前状态不允许回滚：{change.status}")
    steps = repo.list_change_steps(change_id, kind="rollback")
    if not steps:
        raise ChangeError("该变更没有定义回滚步骤")
    tools = load_tools(repo)
    for step in steps:
        tool = tools.get(step.tool_name)
        if tool is None:
            raise ChangeError(f"回滚工具不存在：{step.tool_name}")
        try:
            approval = request_manual_action(
                repo,
                settings,
                tool=tool,
                arguments=dict(step.arguments or {}),
                summary=f"回滚变更「{change.title}」步骤 {step.sequence}：{step.summary}",
                policy={
                    "change_id": change.id,
                    "change_step_id": step.id,
                    "arguments_digest": _digest(step.arguments or {}),
                },
                permission_mode="full",
            )
        except PermissionError as exc:
            raise ChangeError(f"回滚步骤 {step.sequence} 被策略拒绝：{exc}") from exc
        repo.update_change_step(
            step.id, approval_id=approval.id, status="awaiting_approval"
        )
    return repo.update_change(change_id, status="awaiting_rollback_approval")


def execute_rollback(repo: Any, settings: Any, change_id: str) -> Any:
    change = repo.get_change(change_id)
    if change is None:
        raise ChangeError("变更不存在")
    if change.status != "awaiting_rollback_approval":
        raise ChangeError(f"当前状态不允许执行回滚：{change.status}")
    steps = repo.list_change_steps(change_id, kind="rollback")
    approved, rejected = _preflight(repo, steps)
    if rejected:
        return repo.update_change(
            change_id,
            status="failed",
            error="回滚审批被拒绝或已过期",
            finished_at=_now(),
        )
    tools = load_tools(repo)
    repo.update_change(change_id, status="rolling_back")
    succeeded, unknown = _run_steps(repo, settings, approved, tools=tools)
    if not succeeded:
        return repo.update_change(
            change_id,
            status="executing_unknown" if unknown else "failed",
            error="回滚步骤执行失败",
            finished_at=_now(),
        )
    return repo.update_change(
        change_id, status="rollback_verified", error=None, finished_at=_now()
    )


def _now() -> Any:
    from ops_agent.repositories.base import _now as base_now

    return base_now()
