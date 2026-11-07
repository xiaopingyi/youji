"""手动运维操作：把 UI 按钮接到同一条工具审批/执行链路。

审批表要求绑定一次运行，因此这里维护一个隐藏的锚点会话/运行。锚点运行
创建后立即以 succeeded 结束，Worker 不会认领；每次操作只在锚点上追加一条
待审批记录，批准后复用内核的 ``_execute_approved`` 做参数绑定、重放保护
与执行权原子认领。
"""

from __future__ import annotations

import json
import uuid
from typing import Any

from core.graph import _execute_approved
from core.policy.gate import evaluate_tool_call
from core.tools.types import Tool, ToolExecution
from core.tools.validation import validate_arguments

MANUAL_ACTION_SESSION_TITLE = "__ops_manual_actions__"
MANUAL_ACTION_RUN_QUESTION = "__ops_manual_action_anchor__"


def ensure_manual_anchor(repo: Any) -> tuple[str, str]:
    """返回隐藏锚点的 (session_id, run_id)，不存在时创建。"""
    session = next(
        (
            item
            for item in repo.list_sessions()
            if item.title == MANUAL_ACTION_SESSION_TITLE
        ),
        None,
    )
    if session is None:
        session = repo.create_session(
            title=MANUAL_ACTION_SESSION_TITLE,
            workspace_id=None,
            permission_mode="always_ask",
            share_memory=False,
        )
    run = next(
        (
            item
            for item in repo.list_runs(session.id)
            if item.question == MANUAL_ACTION_RUN_QUESTION
        ),
        None,
    )
    if run is None:
        run = repo.create_run(
            session.id,
            MANUAL_ACTION_RUN_QUESTION,
            record_user_message=False,
        )
        repo.finish_run(
            run.id,
            status="succeeded",
            answer="manual-action-anchor",
        )
        repo.mark_session_read(session.id)
        run = repo.get_run(run.id)
    elif run.status not in {"succeeded", "failed", "cancelled"}:
        # 上次进程在创建锚点后崩溃；把它收口，避免 Worker 执行空问题。
        repo.finish_run(
            run.id,
            status="succeeded",
            answer="manual-action-anchor",
        )
        repo.mark_session_read(session.id)
        run = repo.get_run(run.id)
    if run is None:
        raise RuntimeError("无法创建手动操作锚点")
    return session.id, run.id


def request_manual_action(
    repo: Any,
    settings: Any,
    *,
    tool: Tool,
    arguments: dict[str, Any],
    summary: str,
    ttl_minutes: int | None = None,
    policy: dict[str, Any] | None = None,
    permission_mode: str = "always_ask",
) -> Any:
    """校验工具参数与权限闸门，然后创建一条待审批记录。"""
    problems = validate_arguments(tool, arguments, settings)
    if problems:
        raise ValueError("参数校验失败：" + "；".join(problems))
    decision = evaluate_tool_call(
        tool,
        arguments,
        permission_mode=permission_mode,
        settings=settings,
        unattended=False,
    )
    if decision.effect == "deny":
        raise PermissionError(decision.reason)
    _, run_id = ensure_manual_anchor(repo)
    call_id = str(uuid.uuid4())
    approval_policy = {
        "mode": "always_ask",
        "lease_eligible": False,
        **dict(policy or {}),
    }
    return repo.ensure_approval(
        run_id=run_id,
        call_id=call_id,
        tool_name=tool.name,
        arguments=dict(arguments),
        summary=summary,
        ttl_minutes=int(
            ttl_minutes
            or getattr(settings, "approval_ttl_minutes", 30)
            or 30
        ),
        lease_scope=None,
        policy=approval_policy,
    )


def execute_manual_action(
    repo: Any,
    settings: Any,
    *,
    approval_id: str,
    tool: Tool,
) -> ToolExecution:
    """执行已经批准的手动操作；拒绝/过期/重复执行由内核统一处理。"""
    approval = repo.get_approval(approval_id)
    if approval is None:
        raise ValueError("审批不存在")
    if approval.tool_name != tool.name:
        raise ValueError("审批记录与工具不匹配")
    if approval.status == "pending":
        raise ValueError("操作尚未确认")
    arguments = dict(approval.arguments or {})
    call = {
        "id": approval.call_id,
        "type": "function",
        "function": {
            "name": tool.name,
            "arguments": json.dumps(arguments, ensure_ascii=False),
        },
    }
    return _execute_approved(
        call,
        tool,
        {"approval_id": approval.id},
        repo=repo,
        settings=settings,
        runner=tool.runner,
        permission_mode="always_ask",
        unattended=False,
    )
