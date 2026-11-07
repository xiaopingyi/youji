"""同步子智能体：在父 Run 内运行已发布子智能体，结果作为工具结果回传。"""

from __future__ import annotations

import dataclasses
from collections.abc import Callable
from typing import Any

from core.budget import RunBudgetLimits, RunBudgetState
from core.loop import AgentCancelled, run_agent
from core.policy.gate import requires_approval_for
from core.tools.types import AGENT_DELEGATION_TOOL, ToolExecution

TERMINAL_SUBAGENT_STATUSES = ("succeeded", "failed", "cancelled")


def dispatch_background_subagent(
    arguments: dict[str, Any],
    *,
    repo: Any,
    run_id: str,
) -> ToolExecution:
    """创建一个独立的子 Run；父 Run 不必等待，子 Run 由 Worker 并发执行。"""
    agent_id = str(arguments.get("agent_id") or "").strip()
    task = str(arguments.get("task") or "").strip()
    if not agent_id or not task:
        return ToolExecution(False, "agent_id 和 task 不能为空")
    if len(task) > 4000:
        return ToolExecution(False, "task 不能超过 4000 字符")
    agent = repo.get_agent(agent_id)
    if agent is None:
        return ToolExecution(False, f"智能体不存在：{agent_id}")
    if not agent.published_version_id:
        return ToolExecution(False, f"智能体《{agent.name}》尚未发布，不能调度")
    parent = repo.get_run(run_id)
    if parent is None:
        return ToolExecution(False, "父运行不存在")
    parent_session = repo.get_session(parent.session_id)
    if parent_session is None:
        return ToolExecution(False, "父会话不存在")

    child_session = repo.create_session(
        f"子任务 · {agent.name}",
        model_provider_id=getattr(parent_session, "model_provider_id", None),
        model_entry_id=getattr(parent_session, "model_entry_id", None),
        permission_mode=getattr(parent_session, "permission_mode", "auto") or "auto",
        project_alias=getattr(parent_session, "project_alias", None),
        project_aliases=list(getattr(parent_session, "project_aliases", None) or []),
        workspace_id=getattr(parent_session, "workspace_id", None),
        share_memory=bool(getattr(parent_session, "share_memory", True)),
    )
    skill_ids = list(getattr(parent_session, "skill_item_ids", None) or [])
    mcp_ids = getattr(parent_session, "mcp_server_ids", None)
    if skill_ids or mcp_ids is not None:
        try:
            repo.update_session(
                child_session.id,
                skill_item_ids=skill_ids,
                mcp_server_ids=mcp_ids,
            )
        except Exception:
            pass
    child_run = repo.create_run(
        child_session.id,
        task,
        agent_version_id=agent.published_version_id,
        parent_run_id=run_id,
        read_only=bool(getattr(parent, "read_only", False)),
    )
    repo.append_event(
        run_id,
        "subagent_dispatched",
        {
            "agent_id": agent.id,
            "agent_name": agent.name,
            "child_run_id": child_run.id,
            "child_session_id": child_session.id,
            "task": task[:500],
        },
    )
    return ToolExecution(
        True,
        "已派发后台子智能体。\n"
        f"agent：{agent.name}\n"
        f"child_run_id：{child_run.id}\n"
        f"child_session_id：{child_session.id}\n"
        "子任务会独立执行；需要结果时调用 check_subagent 查询，不要假设它已完成。",
    )


def check_background_subagent(
    arguments: dict[str, Any],
    *,
    repo: Any,
    run_id: str,
) -> ToolExecution:
    child_run_id = str(arguments.get("run_id") or "").strip()
    if not child_run_id:
        return ToolExecution(False, "run_id 不能为空")
    child = repo.get_run(child_run_id)
    if child is None or getattr(child, "parent_run_id", None) != run_id:
        return ToolExecution(False, "只能查询当前运行派发的子任务")
    lines = [
        f"子任务状态：{child.status}",
        f"child_run_id：{child.id}",
        f"child_session_id：{child.session_id}",
    ]
    if child.status in TERMINAL_SUBAGENT_STATUSES:
        if child.answer:
            lines.append(f"最终答复：\n{child.answer[:8000]}")
        if child.error:
            lines.append(f"错误：{child.error[:2000]}")
        if not child.answer and not child.error:
            lines.append("子任务没有返回内容。")
    else:
        lines.append("子任务仍在执行；稍后再查询，或继续处理其他工作。")
    return ToolExecution(True, "\n".join(lines))



def run_subagent_task(
    arguments: dict[str, Any],
    *,
    repo: Any,
    settings: Any,
    client: Any,
    tools: dict[str, Any],
    run_id: str,
    session_id: str | None,
    embedder: Any = None,
    model_locked: bool = False,
    on_event: Callable[[str, dict[str, Any]], None] | None = None,
    budget_state: RunBudgetState | None = None,
    budget_limits: RunBudgetLimits | None = None,
) -> ToolExecution:
    agent_id = str(arguments.get("agent_id") or "").strip()
    task = str(arguments.get("task") or "").strip()
    if not agent_id or not task:
        return ToolExecution(False, "agent_id 和 task 不能为空")
    if len(task) > 4000:
        return ToolExecution(False, "task 不能超过 4000 字符")

    agent = repo.get_agent(agent_id)
    if agent is None:
        return ToolExecution(False, f"智能体不存在：{agent_id}")
    if not agent.published_version_id:
        return ToolExecution(False, f"智能体《{agent.name}》尚未发布，不能调度")
    version = repo.get_agent_version(agent.published_version_id)
    if version is None:
        return ToolExecution(False, "子智能体发布版本不存在")
    config = version.config or {}

    allowed = {str(name) for name in (config.get("tools") or [])}
    child_tools = {
        name: tool
        for name, tool in tools.items()
        if name in allowed
        and name != AGENT_DELEGATION_TOOL
        and getattr(tool, "executor", "server") != "client"
        and not requires_approval_for(tool, "auto", settings=settings)
    }

    overrides: dict[str, Any] = {}
    if config.get("model") and not model_locked:
        overrides["model"] = str(config["model"])
    if config.get("knowledge_scope"):
        overrides["knowledge_scope"] = str(config["knowledge_scope"])
    if config.get("context_max_tokens"):
        overrides["context_max_tokens"] = int(config["context_max_tokens"])
    child_settings = dataclasses.replace(settings, **overrides) if overrides else settings
    max_iterations = int(config.get("max_iterations") or settings.default_max_iterations)
    system_prompt = str(config.get("system_prompt") or "").strip() or None

    def emit(kind: str, payload: dict[str, Any]) -> None:
        if on_event is not None:
            on_event(
                kind,
                {
                    **payload,
                    "subagent": {"agent_id": agent.id, "name": agent.name},
                },
            )

    emit(
        "subagent_started",
        {
            "task": task,
            "tools": sorted(child_tools),
            "model": child_settings.model,
        },
    )
    try:
        answer = run_agent(
            task,
            client=client,
            settings=child_settings,
            tools=child_tools,
            max_iterations=max_iterations,
            on_event=emit,
            on_usage=lambda usage: repo.record_usage(
                run_id=run_id, session_id=session_id, **usage
            ),
            should_stop=lambda: repo.is_cancel_requested(run_id),
            system_prompt=system_prompt,
            embedder=embedder,
            budget_state=budget_state,
            budget_limits=budget_limits,
        )
    except AgentCancelled:
        emit("subagent_finished", {"ok": False, "error": "父运行已取消"})
        raise
    except Exception as exc:
        emit("subagent_finished", {"ok": False, "error": str(exc)[:500]})
        return ToolExecution(False, f"子智能体执行失败：{exc}")
    emit("subagent_finished", {"ok": True, "answer_preview": answer[:300]})
    return ToolExecution(True, answer)
