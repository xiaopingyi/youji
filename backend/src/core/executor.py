"""执行一次已认领的运行（LangGraph 版）：含审批中断、挂起落库与恢复。"""

from __future__ import annotations

import dataclasses
import json
import time
from types import SimpleNamespace
from typing import Any

from langgraph.types import Command

from core.context.registry import compose as compose_context
from core.extensions.contracts import RunExtensionContext
from core.extensions.registry import collect_run_tools, prepare_run_settings
from core.policy.contracts import PolicyContext
from core.policy.gate import requires_approval_for
from core.policy.registry import decide as policy_decide
from core.policy.risk import approval_risk_fields, review_command
from core.redaction import redact_text
from core.security import trust
from core.shell_safety import dangerous_command_reason
from core.skill_permissions import load_skill_command_permissions
from core.tools.types import (
    AGENT_DELEGATION_TOOL,
    ASK_USER_QUESTION_TOOL,
    CHECK_SUBAGENT_TOOL,
    COMPLETE_GOAL_TOOL,
    UPDATE_PLAN_TOOL,
    Tool,
)

from core.budget import RunBudgetLimits, RunBudgetState
from core.context_engine import (
    effective_context_budget,
    output_reserve,
    summarize_events,
)
from core.context_store import ContextStore
from core.context_tools import build_context_tools
from core.graph import GRAPH_SYSTEM_PROMPT, build_agent_graph
from core.leases import LEASE_DEFAULT_MINUTES, build_lease_scope
from core.loop import AgentCancelled, evidence_summary
from core.model_errors import friendly_model_error
from core.metering import usage_from_usage
from core.project_memory import build_project_tools, recall_project_context
from core.task_state import plan_gate_required
from core.llm import apply_model_options, run_model_turn
from core.task_context import build_task_context
from core.task_state import apply_run_result, get_or_build_task_state
from core.tool_catalog import TOOL_SEARCH_NAME, TOOL_SEARCH_PROMPT, ToolCatalog

DEFAULT_MAX_ITERATIONS = 12
ATTACHMENT_PROMPT_LIMIT = 15000
ATTACHMENT_TOTAL_LIMIT = 30000


def _attachment_context_for_ids(repo: Any, attachment_ids: list[str]) -> str:
    records = repo.list_attachments_by_ids(list(attachment_ids or []))
    if not records:
        return ""
    parts: list[str] = []
    remaining = ATTACHMENT_TOTAL_LIMIT
    for record in records:
        if not record.text_content or remaining <= 0:
            continue
        text = record.text_content[: min(ATTACHMENT_PROMPT_LIMIT, remaining)]
        parts.append(f"### 附件：{record.filename}\n{text}")
        remaining -= len(text)
    if not parts:
        return ""
    binary = [record.filename for record in records if not record.text_content]
    footer = (
        f"\n\n（以下附件未解析为文本：{'、'.join(binary)}）" if binary else ""
    )
    return (
        "以下是用户附带的文件内容，可能已截断：\n\n"
        + "\n\n".join(parts)
        + footer
    )


def _attachment_context(repo: Any, run: Any) -> str:
    return _attachment_context_for_ids(
        repo, list(getattr(run, "attachment_ids", None) or [])
    )


def _events_with_attachments(
    repo: Any, session_id: str, events: list[Any]
) -> list[Any]:
    """把历史用户消息的附件正文补进投影，保持附件跨轮次可用。"""
    if not any(
        getattr(event, "kind", "") == "message"
        and getattr(event, "role", "") == "user"
        for event in events
    ):
        return list(events)
    attachment_ids: dict[int, list[str]] = {
        message.id: list(getattr(message, "attachment_ids", None) or [])
        for message in repo.list_messages(session_id)
    }
    enriched: list[Any] = []
    for event in events:
        payload = getattr(event, "payload", None) or {}
        message_id = payload.get("message_id")
        ids = attachment_ids.get(message_id) if message_id is not None else None
        if (
            getattr(event, "kind", "") == "message"
            and getattr(event, "role", "") == "user"
            and ids
        ):
            context = _attachment_context_for_ids(repo, ids)
            if context:
                enriched.append(
                    SimpleNamespace(
                        id=getattr(event, "id", 0),
                        kind=event.kind,
                        role=event.role,
                        content=f"{context}\n\n{event.content}",
                        call_id=getattr(event, "call_id", None),
                        tool_name=getattr(event, "tool_name", None),
                        payload=payload,
                        created_at=getattr(event, "created_at", None),
                    )
                )
                continue
        enriched.append(event)
    return enriched


def _prune_checkpoint(checkpointer: Any, thread_id: str) -> None:
    """运行进入终态后删除该线程的 checkpoint，避免无限累积。"""
    delete_thread = getattr(checkpointer, "delete_thread", None)
    if delete_thread is None:
        return
    try:
        delete_thread(thread_id)
    except Exception:
        pass


def _summarize(tool: Tool, arguments: dict[str, Any]) -> str:
    if tool.approval_summary is not None:
        return tool.approval_summary(arguments)
    return f"执行 {tool.name}：{arguments}"


def filter_read_only_tools(tools: dict[str, Tool]) -> dict[str, Tool]:
    """定时任务无人值守：只保留无需审批的只读工具。"""
    return {
        name: tool
        for name, tool in tools.items()
        if tool.read_only
        and not tool.requires_approval
        and tool.executor != "client"
        and tool.name != AGENT_DELEGATION_TOOL
    }


def _resolve_agent_runtime(
    run: Any,
    *,
    repo: Any,
    settings: Any,
    tools: dict[str, Tool],
    model_locked: bool = False,
    extra_tools: list[str] | None = None,
):
    """按运行绑定的智能体版本解析，并叠加会话级技能。"""
    effective_settings = settings
    system_prompt = settings.default_system_prompt or GRAPH_SYSTEM_PROMPT
    tools_for_run = tools
    max_iterations = settings.default_max_iterations
    config: dict[str, Any] = {}
    version_id = getattr(run, "agent_version_id", None)
    if version_id:
        version = repo.get_agent_version(version_id)
        if version is not None:
            config = version.config or {}
            overrides: dict[str, Any] = {}
            if config.get("model") and not model_locked:
                overrides["model"] = str(config["model"])
            if config.get("knowledge_scope"):
                overrides["knowledge_scope"] = str(config["knowledge_scope"])
            if config.get("context_max_tokens"):
                overrides["context_max_tokens"] = int(config["context_max_tokens"])
            if overrides:
                effective_settings = dataclasses.replace(settings, **overrides)
            if config.get("system_prompt"):
                system_prompt = str(config["system_prompt"])
            allowed = [str(name) for name in (config.get("tools") or [])]
            for name in extra_tools or []:
                if name not in allowed:
                    allowed.append(name)
            tools_for_run = {
                name: tool for name, tool in tools.items() if name in allowed
            }
            max_iterations = int(
                config.get("max_iterations") or settings.default_max_iterations
            )

    session = repo.get_session(run.session_id)
    skill_ids = list(
        dict.fromkeys(
            [
                *(str(item) for item in (getattr(session, "skill_item_ids", None) or [])),
                *(str(item) for item in (config.get("skill_item_ids") or [])),
            ]
        )
    )
    if skill_ids:
        existing = {
            str(item.get("item_id"))
            for item in (config.get("skills") or [])
            if isinstance(item, dict)
        }
        parts = [system_prompt] if system_prompt else []
        for skill_id in skill_ids:
            if skill_id in existing:
                continue
            item = repo.get_library_item(skill_id)
            version = repo.latest_library_version(skill_id)
            if item is None or version is None:
                continue
            parts.append(f"## 技能：{item.name}\n{version.content.strip()}")
        system_prompt = "\n\n".join(parts).strip()

    if skill_ids:
        skill_policies = load_skill_command_permissions(repo, skill_ids)
        if skill_policies:
            effective_settings = dataclasses.replace(
                effective_settings,
                skill_command_permissions=tuple(skill_policies),
            )

    # 有项目 Wiki 工具时提示先查事实，避免已有结论还反复上机采集
    if "search_wiki" in tools_for_run:
        system_prompt = (
            (system_prompt + "\n\n" if system_prompt else "")
            + "## Wiki 优先原则（强制）\n"
            "本项目的运维 Wiki 已经沉淀了主机、服务、部署、Nginx、备份等事实。\n"
            "**任何关于主机状态、服务部署、端口、重启方式、部署路径的问题，必须先调用 search_wiki 检索 Wiki；"
            "检索到相关页面后，调用 wiki_read 获取完整内容。**\n"
            "Wiki 已有的事实不要重复上机采集（不要用 run_command/run_shell/check_service_status 去服务器查询已有信息）。"
            "只有 Wiki 缺失或明确过期时才去服务器确认，并在回答中说明 Wiki 缺什么。"
        ).strip()

    if any(
        name in tools_for_run
        for name in ("config_list", "config_plan", "config_apply")
    ):
        system_prompt = (
            (system_prompt + "\n\n" if system_prompt else "")
            + "用户要求新建工作区、服务器、跳板机/堡垒机或连接链路时："
            "先用 config_list 检查已有对象，禁止猜测 ID 或重复创建；"
            "再用 config_plan 生成新建计划，把缺失字段、冲突和密钥需求告诉用户；"
            "计划必须先让用户确认，确认后再调用 config_apply（该工具会再次审批）。"
            "绝不要在聊天里索取、记录或回显密码、OTP 种子等敏感信息；"
            "需要密码时只提示用户通过安全填密弹窗填写。"
        ).strip()

    return effective_settings, system_prompt, tools_for_run, max_iterations


def execute_run(
    run_id: str,
    *,
    repo: Any,
    settings: Any,
    client: Any,
    tools: dict[str, Tool],
    checkpointer: Any,
    embedder: Any = None,
    permission_mode: str = "auto",
    model_locked: bool = False,
    read_only_only: bool = False,
    workspace: Any = None,
    extra_tools: list[str] | None = None,
) -> None:
    run = repo.get_run(run_id)
    if run is None or run.status != "running":
        return

    context_store = ContextStore(
        repo,
        retention_days=int(
            getattr(settings, "context_ref_retention_days", 30) or 30
        ),
        max_total_bytes=int(
            getattr(settings, "context_ref_max_bytes", 512 * 1024 * 1024)
            or 512 * 1024 * 1024
        ),
    )

    effective_settings, system_prompt, tools_for_run, max_iterations = _resolve_agent_runtime(
        run,
        repo=repo,
        settings=settings,
        tools=tools,
        model_locked=model_locked,
        extra_tools=extra_tools,
    )
    effective_settings = prepare_run_settings(
        effective_settings,
        RunExtensionContext(repo=repo, settings=effective_settings, run=run),
    )
    session = repo.get_session(run.session_id)
    session_aliases = list(getattr(session, "project_aliases", None) or [])
    if not session_aliases and getattr(session, "project_alias", None):
        session_aliases = [str(session.project_alias)]
    environment_alias = session_aliases[0] if len(session_aliases) == 1 else None
    prior_events = repo.list_session_events(run.session_id, before_run_id=run.id)
    try:
        task_state = get_or_build_task_state(repo, run.session_id)
    except Exception as exc:
        repo.append_event(
            run.id,
            "task_state_error",
            {"stage": "load", "error": str(exc)[:500]},
        )
        raise
    has_refs = any(
        (getattr(event, "payload", None) or {}).get("ref")
        for event in prior_events
    )
    context_tools = build_context_tools(
        repo,
        context_store,
        run.session_id,
        has_history=bool(prior_events),
        has_refs=has_refs,
        run_id=run.id,
    )
    tools_for_run = {**context_tools, **tools_for_run}
    tools_for_run = {
        **tools_for_run,
        **collect_run_tools(
            RunExtensionContext(
                repo=repo,
                settings=effective_settings,
                workspace=workspace,
                session=session,
                run=run,
                read_only=read_only_only,
                permission_mode=permission_mode,
            )
        ),
    }
    if workspace is not None:
        tools_for_run = {
            **tools_for_run,
            **build_project_tools(
                repo,
                embedder,
                workspace_id=workspace.id,
                environment_alias=environment_alias,
                session_id=run.session_id,
                knowledge_visibility=effective_settings.knowledge_scope,
            ),
        }
        system_prompt += compose_context(
            effective_settings, workspace=workspace, max_priority=20
        )
    # 交互式提问是通用能力：即使用智能体显式配置了工具白名单也保留；
    # 无人值守运行随后会被只读过滤器剔除。
    ask_tool = tools.get(ASK_USER_QUESTION_TOOL)
    if ask_tool is not None:
        tools_for_run.setdefault(ASK_USER_QUESTION_TOOL, ask_tool)
    if read_only_only:
        tools_for_run = filter_read_only_tools(tools_for_run)
    plan_tool = tools.get(UPDATE_PLAN_TOOL)
    if plan_tool is not None:
        tools_for_run.setdefault(UPDATE_PLAN_TOOL, plan_tool)
    if AGENT_DELEGATION_TOOL in tools_for_run:
        check_tool = tools.get(CHECK_SUBAGENT_TOOL)
        if check_tool is not None:
            tools_for_run.setdefault(CHECK_SUBAGENT_TOOL, check_tool)
    if getattr(session, "goal_mode", False):
        goal_tool = tools.get(COMPLETE_GOAL_TOOL)
        if goal_tool is not None:
            tools_for_run.setdefault(COMPLETE_GOAL_TOOL, goal_tool)
        system_prompt += (
            "\n\n目标模式：持续执行直到满足目标验收标准。"
            "目标完成、验证通过后必须调用 complete_goal 并附上证据；"
            "不要在没有完成时调用。若仍有阻塞，直接说明阻塞和下一步。"
        )
    else:
        tools_for_run.pop(COMPLETE_GOAL_TOOL, None)
    catalog = ToolCatalog(tools_for_run, embedder=embedder)
    tool_list_change = bool(
        getattr(effective_settings, "supports_tool_list_change", True)
    )
    static_tools = None if tool_list_change else catalog.static_tools(run.question)
    if static_tools is not None:
        initial_visible, preloaded = static_tools, []
    else:
        initial_visible, preloaded = catalog.initial_visible_tools(run.question)
    system_prompt += compose_context(effective_settings, min_priority=21)
    if TOOL_SEARCH_NAME in initial_visible:
        system_prompt += TOOL_SEARCH_PROMPT
    if permission_mode == "full" and not read_only_only:
        system_prompt += (
            "\n\n当前会话为完全访问模式：可调用 run_shell 在授权主机执行任意命令，"
            "支持管道、重定向和 sudo -n。普通命令直接执行；rm -rf 关键路径、"
            "格式化磁盘、关机等灾难性命令会再次请求人工确认。未审核的 MCP 工具和"
            "第三方写操作仍会请求审批。不要使用交互式命令；"
            "sudo 需要主机为当前 SSH 用户配置 NOPASSWD。"
        )
    if read_only_only:
        system_prompt += (
            "\n\n本次运行处于无人值守只读模式："
            "只能使用只读工具，不要请求人工审批或等待交互；"
            "发现需要变更时只输出建议，不要尝试执行。"
        )
    budget = effective_context_budget(effective_settings)
    reserve = output_reserve(effective_settings)
    recall = None
    if workspace is not None and getattr(workspace, "index_enabled", True):
        prompt_limit = max(1000, budget - reserve)
        recall_budget = min(2000, max(300, int(prompt_limit * 0.2)))
        recall = recall_project_context(
            repo,
            embedder,
            workspace_id=workspace.id,
            environment_alias=environment_alias,
            session_id=run.session_id,
            question=run.question,
            token_budget=recall_budget,
            knowledge_visibility=effective_settings.knowledge_scope,
        )
        if recall.items or recall.degraded:
            repo.append_event(run.id, "context_recalled", recall.as_event())
    budget_limits = RunBudgetLimits.from_settings(effective_settings)
    graph = build_agent_graph(
        client=client,
        settings=effective_settings,
        tools=tools_for_run,
        catalog=catalog,
        repo=repo,
        checkpointer=checkpointer,
        max_iterations=max_iterations,
        permission_mode=permission_mode,
        embedder=embedder,
        model_locked=model_locked,
        context_budget=budget,
        output_reserve_tokens=reserve,
        context_store=context_store,
        budget_limits=budget_limits,
        unattended=read_only_only,
        static_tools=static_tools,
    )
    config = {"configurable": {"thread_id": run_id, "session_id": run.session_id}}
    try:
        client_result = repo.claim_completed_client_tool(run_id)
        resume = repo.take_resumable_approval(run_id)
        if client_result is not None:
            result = graph.invoke(
                Command(
                    resume={
                        "client_tool_result": client_result.result_content or "",
                        "is_error": client_result.is_error,
                    }
                ),
                config,
            )
        elif resume is not None:
            result = graph.invoke(
                Command(resume={"approval_id": resume.id, "decision": resume.status}), config
            )
        else:
            attachment_context = _attachment_context(repo, run)
            agent_question = (
                f"{attachment_context}\n\n用户问题：{run.question}"
                if attachment_context
                else run.question
            )
            if recall is not None and recall.text:
                agent_question = recall.text + "\n\n" + agent_question
            runtime_events = _events_with_attachments(
                repo, run.session_id, prior_events
            )

            def build_context(
                events: list[Any],
                prompt: str,
                summary_override: tuple[str, int] | None = None,
            ):
                ref_loader = lambda ref: context_store.read(
                    ref, session_id=run.session_id
                )
                state = task_state
                if summary_override is not None:
                    state = dataclasses.replace(
                        task_state,
                        summary=summary_override[0],
                        summary_covers_event_id=summary_override[1],
                    )
                # 摘要覆盖点之前的事件不再读取；事件日志仍完整保留用于审计。
                task_events = [
                    event
                    for event in events
                    if int(getattr(event, "id", 0) or 0)
                    > state.summary_covers_event_id
                ]
                return build_task_context(
                    task_events,
                    state,
                    system_prompt=prompt,
                    question=agent_question,
                    tools=initial_visible,
                    max_tokens=budget,
                    output_reserve_tokens=reserve,
                    ref_loader=ref_loader,
                )

            effective_system_prompt, projected, fit = build_context(
                runtime_events, system_prompt
            )
            if fit.dropped_events:
                latest = next(
                    (
                        event
                        for event in reversed(prior_events)
                        if event.kind == "compaction"
                    ),
                    None,
                )
                repo.append_event(
                    run.id,
                    "context_compacting",
                    {
                        "event_count": len(fit.dropped_events),
                        "tokens_before": fit.raw_prompt_tokens,
                    },
                )
                summary, method = summarize_events(
                    fit.dropped_events,
                    client=client,
                    settings=effective_settings,
                    previous_summary=str(getattr(latest, "content", "") or ""),
                )
                covered = max(
                    int(getattr(event, "id", 0) or 0)
                    for event in fit.dropped_events
                )
                dropped_count = len(fit.dropped_events)
                tokens_before = fit.raw_prompt_tokens
                repo.append_session_event(
                    run.session_id,
                    kind="compaction",
                    role="system",
                    content=summary,
                    run_id=run.id,
                    payload={
                        "covers_through_event_id": covered,
                        "method": method,
                        "event_count": dropped_count,
                        "tokens_before": tokens_before,
                    },
                )
                effective_system_prompt, projected, fit = build_context(
                    runtime_events,
                    system_prompt,
                    summary_override=(summary, covered),
                )
                repo.append_event(
                    run.id,
                    "context_compacted",
                    {
                        "covers_through_event_id": covered,
                        "method": method,
                        "event_count": dropped_count,
                        "tokens_before": tokens_before,
                        "tokens_after": fit.prompt_tokens,
                        "summary": summary[:600],
                    },
                )
            messages: list[dict[str, Any]] = [
                {"role": "system", "content": effective_system_prompt}
            ]
            messages.extend(projected)
            result = graph.invoke(
                {
                    "messages": messages,
                    "steps": 0,
                    "loaded_tools": preloaded,
                    "budget": RunBudgetState().as_dict(),
                },
                config,
            )
        _settle_result(
            run,
            result,
            repo=repo,
            tools=tools_for_run,
            settings=effective_settings,
            client=client,
            permission_mode=permission_mode,
            unattended=read_only_only,
        )
    except AgentCancelled:
        repo.finish_run(run_id, status="cancelled")
    except Exception as exc:  # 运行失败必须落库并暴露给前端，而不是让 Worker 崩溃
        raw = str(exc)
        friendly = friendly_model_error(exc)
        message = friendly or raw
        repo.append_event(
            run_id,
            "error",
            {
                "message": message,
                "detail": raw[:800],
                "model_unavailable": friendly is not None,
            },
        )
        repo.finish_run(run_id, status="failed", error=message)
    finally:
        try:
            apply_run_result(repo, run.session_id, run.id)
        except Exception as exc:
            repo.append_event(
                run_id,
                "task_state_error",
                {"stage": "apply", "error": str(exc)[:500]},
            )
        current = repo.get_run(run_id)
        if current is not None and current.status in (
            "succeeded",
            "failed",
            "cancelled",
        ):
            _prune_checkpoint(checkpointer, run_id)


def _current_run_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    for index in range(len(messages) - 1, -1, -1):
        if messages[index].get("role") == "user":
            return messages[index:]
    return messages


def _retry_final_answer(
    run: Any,
    messages: list[dict[str, Any]],
    *,
    repo: Any,
    client: Any,
    settings: Any,
) -> tuple[str, bool]:
    """模型只输出推理、正文为空时，用精简上下文补一次最终结论。"""
    current = _current_run_messages(messages)
    question = str(getattr(run, "question", "") or "").strip()
    evidence = evidence_summary(current, include_advice=False)
    request_options: dict[str, Any] = {
        "model": settings.model,
        "messages": [
            {
                "role": "system",
                "content": (
                    "你是服务器运维助手。请基于给出的检查结果，用中文直接给出最终结论。"
                    "不要调用工具，不要复述执行过程；如果信息不足，明确说明还缺什么。"
                ),
            },
            {
                "role": "user",
                "content": f"用户问题：{question}\n\n已确认的执行结果：\n{evidence}",
            },
        ],
        "temperature": 0,
        "max_tokens": max(output_reserve(settings), 8192),
    }
    apply_model_options(settings, request_options)
    started = time.perf_counter()
    try:
        turn = run_model_turn(client, request_options, settings=settings)
    except Exception as exc:
        repo.append_event(
            run.id,
            "answer_retry",
            {"ok": False, "error": str(exc)[:300]},
        )
        return "", False
    elapsed_ms = int((time.perf_counter() - started) * 1000)
    content = (turn.content or "").strip()
    lowered = content.lower()
    if "<tool_call>" in lowered or "<function=" in lowered:
        content = ""
    try:
        usage = usage_from_usage(
            turn.usage,
            messages=request_options["messages"],
            completion_text=content,
        )
        repo.record_usage(
            run_id=run.id,
            session_id=run.session_id,
            model=settings.model,
            latency_ms=elapsed_ms,
            cost_usd=0.0,
            **usage,
        )
    except Exception:
        pass
    repo.append_event(
        run.id,
        "answer_retry",
        {
            "ok": bool(content),
            "content_chars": len(content),
            "reasoning_chars": len(turn.reasoning or ""),
            "finish_reason": turn.finish_reason,
            "latency_ms": elapsed_ms,
        },
    )
    return content, True


def _settle_result(
    run: Any,
    result: Any,
    *,
    repo: Any,
    tools: dict[str, Tool],
    settings: Any,
    client: Any,
    permission_mode: str = "auto",
    unattended: bool = False,
) -> None:
    messages = (result or {}).get("messages") or []
    last = messages[-1] if messages else None
    if (last or {}).get("tool_calls"):
        _handle_suspension(
            run,
            last,
            repo=repo,
            tools=tools,
            settings=settings,
            permission_mode=permission_mode,
            unattended=unattended,
        )
        return
    current_messages = _current_run_messages(messages)
    answer = ((last or {}).get("content") or "").strip()
    lowered = answer.lower()
    if not answer or "<tool_call>" in lowered or "<function=" in lowered:
        retry_answer, retried = _retry_final_answer(
            run,
            messages,
            repo=repo,
            client=client,
            settings=settings,
        )
        if retry_answer:
            answer = retry_answer
        else:
            answer = (
                "⚠️ 本次运行未生成最终结论（模型返回空回答或达到输出长度上限）。"
                "以下是本次执行的工具摘要，任务可能未完成。\n\n"
                + evidence_summary(current_messages)
            )
            repo.append_event(
                run.id,
                "answer_incomplete",
                {"reason": "empty_final_answer", "retried": retried},
            )
    # 模型会把工具输出里的凭据原样复述出来（live 评测实测到），
    # 落库/展示前统一脱敏一次：日志、事件、最终回答用同一套规则。
    redacted_answer = redact_text(answer)
    if redacted_answer != answer:
        repo.append_event(
            run.id,
            "answer_redacted",
            {"reason": "secret_patterns_in_answer", "chars": len(answer)},
        )
        answer = redacted_answer
    repo.add_message(run.session_id, "assistant", answer, run_id=run.id)
    repo.append_event(run.id, "answer", {"content": answer})
    repo.finish_run(run.id, status="succeeded", answer=answer)
    try:
        session = repo.get_session(run.session_id)
        workspace = (
            repo.get_workspace(session.workspace_id)
            if session is not None and session.workspace_id
            else None
        )
        if (
            session is not None
            and session.share_memory
            and workspace is not None
            and getattr(workspace, "archived_at", None) is None
            and not getattr(run, "scheduled_task_id", None)
        ):
            repo.enqueue_memory_job(workspace_id=workspace.id, run_id=run.id)
    except Exception:
        # 记忆整理失败不能影响已完成的运行结果
        pass


def _handle_suspension(
    run: Any,
    last_message: dict[str, Any] | None,
    *,
    repo: Any,
    tools: dict[str, Tool],
    settings: Any,
    permission_mode: str = "auto",
    unattended: bool = False,
    client: Any = None,
) -> None:
    """挂起处理：为第一个尚无决策的写操作创建审批记录并发出事件。"""
    target = None
    for call in (last_message or {}).get("tool_calls") or []:
        tool = tools.get(call["function"]["name"])
        if tool is None:
            continue
        try:
            arguments = json.loads(call["function"].get("arguments") or "{}")
        except json.JSONDecodeError:
            arguments = {}
        if tool.name == UPDATE_PLAN_TOOL and plan_gate_required(repo, run.session_id):
            approval = repo.find_approval(run.id, call["id"])
            target = (call, tool, approval, arguments)
            break
        if tool.executor == "client":
            record = repo.ensure_client_tool_call(
                run_id=run.id,
                call_id=call["id"],
                tool_name=tool.name,
                arguments=arguments,
            )
            if record.status == "pending":
                repo.update_run_status(run.id, "waiting_client_tool")
                repo.append_event(
                    run.id,
                    "client_tool_required",
                    {
                        "call_id": call["id"],
                        "tool": tool.name,
                        "arguments": arguments,
                    },
                )
                return
            # 同一轮里客户端工具已经完成（例如先调本地时间再调写工具），
            # 继续检查后面的工具，否则后续审批会被漏掉，运行一直停在 running
            continue
        # 必须与工具节点用同一套判断（含 tainted），否则会出现
        # "节点挂起等审批、挂起处理却认为不需要审批"的错位。
        if not requires_approval_for(
            tool,
            permission_mode,
            arguments,
            settings=settings,
            unattended=unattended,
            tainted=trust.run_tainted(repo, run.id),
        ):
            continue
        approval = repo.find_approval(run.id, call["id"])
        if approval is None or approval.status == "pending":
            target = (call, tool, approval, arguments)
            break
    if target is None:
        repo.append_event(run.id, "error", {"message": "运行挂起但未找到待审批操作"})
        repo.finish_run(run.id, status="failed", error="运行挂起但未找到待审批操作")
        return

    call, tool, existing, arguments = target
    verdict = policy_decide(
        tool,
        arguments,
        PolicyContext(
            settings=settings,
            permission_mode=permission_mode,
            unattended=unattended,
        ),
    )
    policy_fields = (
        dict(verdict.details.get("approval_fields") or {})
        if verdict is not None
        else None
    )
    parser_status = (
        str(verdict.details.get("parser_status") or "")
        if verdict is not None
        else ""
    )
    matched_rule_names = (
        list(verdict.details.get("matched_rule_names") or [])
        if verdict is not None
        else []
    )
    policy_event = (
        verdict.metadata.get("policy") if verdict is not None else None
    )
    command = arguments.get("command")
    dangerous = bool(
        tool.destructive
        and isinstance(command, str)
        and dangerous_command_reason(command) is not None
    )
    if policy_fields is not None:
        policy_fields["dangerous"] = dangerous
    lease_scope = build_lease_scope(
        tool, arguments, permission_mode=permission_mode
    )
    summary = _summarize(tool, arguments)
    if verdict is not None and verdict.effect != "allow":
        summary = f"{summary}（{verdict.reason}）"
    risk_review = None
    if (
        client is not None
        and verdict is not None
        and verdict.effect == "ask"
        and parser_status in {"unresolved", "partial"}
    ):
        workspace_id = None
        get_session = getattr(repo, "get_session", None)
        if callable(get_session):
            try:
                session_record = get_session(run.session_id)
                workspace_id = getattr(session_record, "workspace_id", None)
            except Exception:
                workspace_id = None
        risk_review = review_command(
            client=client,
            settings=settings,
            tool=tool.name,
            arguments=arguments,
            parser_status=parser_status,
            mode=permission_mode,
            matched_rules=matched_rule_names,
            repo=repo,
            workspace_id=workspace_id,
        )
    risk_fields = approval_risk_fields(
        effect=verdict.effect if verdict is not None else "ask",
        code=verdict.code if verdict is not None else "",
        dangerous=dangerous,
        parser_status=parser_status,
        risk_review=risk_review,
    )
    approval = existing or repo.ensure_approval(
        run_id=run.id,
        call_id=call["id"],
        tool_name=tool.name,
        arguments=arguments,
        summary=summary,
        ttl_minutes=settings.approval_ttl_minutes,
        lease_scope=lease_scope,
        policy=policy_fields,
        risk_review=risk_review,
    )
    repo.update_run_status(run.id, "waiting_approval")
    if existing is None:
        repo.append_event(
            run.id,
            "approval_required",
            {
                "approval_id": approval.id,
                "call_id": call["id"],
                "tool": tool.name,
                "arguments": arguments,
                "summary": approval.summary,
                "dangerous": dangerous,
                "policy": policy_event,
                "risk_review": risk_review,
                **risk_fields,
                "expires_at": approval.expires_at.isoformat(),
                "lease": {
                    "eligible": lease_scope is not None,
                    "minutes": LEASE_DEFAULT_MINUTES,
                    "label": lease_scope.get("label") if lease_scope else "",
                    "kind": lease_scope.get("kind") if lease_scope else None,
                },
            },
        )

    # 同一条 assistant 消息里后续还需要审批的调用也提前建好审批记录，
    # 前端可以一次“全部批准”，不必等每一条执行时再逐条打断。
    target_call_id = call["id"]
    for extra in (last_message or {}).get("tool_calls") or []:
        extra_id = extra.get("id")
        if not extra_id or extra_id == target_call_id:
            continue
        extra_tool = tools.get(extra["function"]["name"])
        if extra_tool is None or extra_tool.executor == "client":
            continue
        if extra_tool.name == UPDATE_PLAN_TOOL and plan_gate_required(
            repo, run.session_id
        ):
            continue
        try:
            extra_args = json.loads(extra["function"].get("arguments") or "{}")
        except json.JSONDecodeError:
            extra_args = {}
        if not requires_approval_for(
            extra_tool,
            permission_mode,
            extra_args,
            settings=settings,
            unattended=unattended,
            tainted=trust.run_tainted(repo, run.id),
        ):
            continue
        if repo.find_approval(run.id, extra_id) is not None:
            continue
        _create_pending_approval(
            run,
            extra,
            extra_tool,
            extra_args,
            repo=repo,
            settings=settings,
            permission_mode=permission_mode,
            unattended=unattended,
        )


def _create_pending_approval(
    run: Any,
    call: dict[str, Any],
    tool: Tool,
    arguments: dict[str, Any],
    *,
    repo: Any,
    settings: Any,
    permission_mode: str,
    unattended: bool,
) -> None:
    """为同一轮里的后续调用补建审批；不做 AI 风险复核，避免一次跑多次模型。"""
    verdict = policy_decide(
        tool,
        arguments,
        PolicyContext(
            settings=settings,
            permission_mode=permission_mode,
            unattended=unattended,
        ),
    )
    policy_fields = (
        dict(verdict.details.get("approval_fields") or {})
        if verdict is not None
        else None
    )
    parser_status = (
        str(verdict.details.get("parser_status") or "")
        if verdict is not None
        else ""
    )
    command = arguments.get("command")
    dangerous = bool(
        tool.destructive
        and isinstance(command, str)
        and dangerous_command_reason(command) is not None
    )
    if policy_fields is not None:
        policy_fields["dangerous"] = dangerous
    lease_scope = build_lease_scope(
        tool, arguments, permission_mode=permission_mode
    )
    summary = _summarize(tool, arguments)
    if verdict is not None and verdict.effect != "allow":
        summary = f"{summary}（{verdict.reason}）"
    risk_fields = approval_risk_fields(
        effect=verdict.effect if verdict is not None else "ask",
        code=verdict.code if verdict is not None else "",
        dangerous=dangerous,
        parser_status=parser_status,
        risk_review=None,
    )
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id=call["id"],
        tool_name=tool.name,
        arguments=arguments,
        summary=summary,
        ttl_minutes=settings.approval_ttl_minutes,
        lease_scope=lease_scope,
        policy=policy_fields,
        risk_review=None,
    )
    repo.append_event(
        run.id,
        "approval_required",
        {
            "approval_id": approval.id,
            "call_id": call["id"],
            "tool": tool.name,
            "arguments": arguments,
            "summary": approval.summary,
            "dangerous": dangerous,
            "policy": verdict.metadata.get("policy") if verdict is not None else None,
            "risk_review": None,
            **risk_fields,
            "expires_at": approval.expires_at.isoformat(),
            "lease": {
                "eligible": lease_scope is not None,
                "minutes": LEASE_DEFAULT_MINUTES,
                "label": lease_scope.get("label") if lease_scope else "",
                "kind": lease_scope.get("kind") if lease_scope else None,
            },
        },
    )
