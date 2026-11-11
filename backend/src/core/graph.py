"""LangGraph 版 Agent 执行图：模型循环 + 人工审批中断与恢复。"""

from __future__ import annotations

import json
import time
from typing import Any, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt

from core.audit import command_preview
from core.budget import RunBudgetLimits, RunBudgetState, usage_cost
from core.policy.contracts import PolicyContext
from core.policy.modes import stricter_mode
from core.policy.registry import (
    revalidate as revalidate_policy,
    revalidation_available,
)
from core.shell_safety import dangerous_command_reason

from core.config import Settings
from core.context_engine import (
    effective_context_budget,
    fit_existing_messages,
    output_reserve,
)
from core.context_store import ContextStore
from core.context_tools import build_context_tools
from core.leases import build_lease_scope
from core.loop import (
    AGENT_SYSTEM_PROMPT,
    AgentCancelled,
    budget_exhausted_answer,
    dispatch_tool_call,
)
from core.llm import apply_model_options, model_tools_enabled, run_model_turn
from core.metering import usage_from_usage
from core.policy.gate import evaluate_tool_call
from core.security import trust
from core.streaming import (
    SnapshotWriter,
    StreamAborted,
    supports_parallel_tool_calls,
)
from core.tool_stream import tool_output_scope
from core.task_state import mark_goal_completed, mark_plan_approved, plan_gate_required
from core.subagent import (
    check_background_subagent,
    dispatch_background_subagent,
    run_subagent_task,
)
from core.tool_catalog import TOOL_SEARCH_NAME, ToolCatalog
from core.tools.errors import BUDGET, PERMANENT, POLICY, classify_exception
from core.tools.types import (
    AGENT_DELEGATION_TOOL,
    CHECK_SUBAGENT_TOOL,
    COMPLETE_GOAL_TOOL,
    READ_CONTEXT_REF_TOOL,
    UPDATE_PLAN_TOOL,
    Tool,
    ToolExecution,
    failed,
)
from core.tools.validation import tool_schemas, validate_arguments


GRAPH_SYSTEM_PROMPT = AGENT_SYSTEM_PROMPT + """

审批规则：
- 重启服务等写操作需要人工审批，在获得批准前不会真正执行。
- 如果审批被拒绝或已过期，尊重决定并给出替代建议，不要绕过审批重复尝试。

提问规则：
- 确实需要用户在几个方案之间拍板、且无法从上下文或安全默认值推断时，调用 AskUserQuestion 让用户直接点选；不要在正文里列 A/B/C 让用户手打。
- 不要用它确认工具授权、审批或“是否继续”，这些有专门按钮；能自行判断的事不要问。

委派规则：
- 独立、耗时长、可以和其他工作并行的任务，调用 dispatch_subagent 并设置 background=true；拿到 child_run_id 后继续主任务。
- 需要结果时调用 check_subagent 查询；子任务未完成时不要假设它已经完成。
- 必须等子任务结果才能继续时，使用 background=false。"""


class AgentState(TypedDict):
    messages: list[dict[str, Any]]
    steps: int
    loaded_tools: list[str]
    budget: dict[str, Any]


def _route_after_model(state: AgentState) -> str:
    last = state["messages"][-1]
    return "tools" if last.get("tool_calls") else "end"


def _parse_arguments(raw: str | None) -> dict[str, Any]:
    try:
        value = json.loads(raw or "{}")
    except json.JSONDecodeError:
        return {}
    return value if isinstance(value, dict) else {}


def _stagnating(messages: list[dict[str, Any]]) -> bool:
    """最近多次工具结果没有新信息时，强制模型停止继续试错并总结。

    判定优先用我们自己的结构化标记（``[tool_error:policy]`` 等），
    远端返回的散文（permission denied / 无输出）只作为补充：
    散文会随系统语言、日志格式变化，标记不会。
    """
    # 只统计"本轮"的工具结果：遇到新的用户问题、最终回答或系统消息就停。
    # 否则上一轮遗留的空结果会让新的一轮一上来就被强制总结，模型从此不再调用工具。
    tool_messages: list[dict[str, Any]] = []
    for message in reversed(messages):
        role = message.get("role")
        if role == "tool":
            tool_messages.append(message)
        elif role == "assistant" and message.get("tool_calls"):
            # 同一轮里 assistant(tool_calls) 与 tool 交替出现，属于同一次尝试
            continue
        else:
            break
        if len(tool_messages) >= 4:
            break
    if len(tool_messages) < 3:
        return False
    uninformative = 0
    for message in tool_messages:
        content = str(message.get("content") or "").strip().lower()
        if (
            not content
            or content in {"(无输出)", "(no output)", "-- no entries --"}
            or "[tool_error:policy]" in content
            or "[tool_error:budget]" in content
            or "permission denied" in content
            or "无输出" in content
        ):
            uninformative += 1
    return uninformative >= 3


def _call_model_node(
    state,
    config,
    *,
    client,
    settings,
    catalog,
    repo,
    max_iterations,
    context_budget=None,
    output_reserve_tokens=None,
    budget_limits=None,
    static_tools=None,
):
    run_id = config["configurable"]["thread_id"]
    if repo.is_cancel_requested(run_id):
        raise AgentCancelled("运行已被取消")
    limits = budget_limits or RunBudgetLimits.from_settings(settings)
    run_budget = RunBudgetState.from_mapping(state.get("budget"))
    steps = int(state.get("steps") or 0) + 1
    reasons = run_budget.reasons(limits)
    if steps > max_iterations:
        reasons.append(f"达到最大工具轮数（{max_iterations}）")
    if reasons:
        summary = budget_exhausted_answer(
            state["messages"], reasons, run_budget, limits
        )
        repo.append_event(
            run_id,
            "budget_exceeded",
            {
                "reasons": reasons,
                "usage": run_budget.as_dict(),
                "limits": limits.as_dict(),
                "summary": summary[:600],
            },
        )
        return {
            "messages": state["messages"]
            + [{"role": "assistant", "content": summary, "tool_calls": []}],
            "steps": steps,
            "budget": run_budget.as_dict(),
        }
    started_at = time.perf_counter()
    if not getattr(settings, "supports_tool_list_change", True) and static_tools:
        # 网关不支持运行中增减工具：每次调用都发同一份固定工具集。
        visible_tools = static_tools
    else:
        visible_tools = catalog.visible_tools(state.get("loaded_tools") or [])
    injected = repo.claim_run_injections(run_id)
    injected_messages = [
        {"role": "user", "content": str(getattr(item, "content", "") or "")}
        for item in injected
        if str(getattr(item, "content", "") or "").strip()
    ]
    if injected_messages:
        repo.append_event(
            run_id,
            "user_injection",
            {
                "count": len(injected_messages),
                "source_run_ids": [
                    getattr(item, "source_run_id", None) for item in injected
                ],
            },
        )
    state_messages = list(state["messages"]) + injected_messages
    force_summary = not injected_messages and _stagnating(state_messages)
    request_messages = list(state_messages)
    if force_summary:
        request_messages.append(
            {
                "role": "user",
                "content": (
                    "[系统要求] 最近多次工具调用没有返回新信息（无输出、无日志或权限不足）。"
                    "不要再调用工具；请用中文总结已经确认的事实、未完成的检查、"
                    "需要的权限或下一步建议。"
                ),
            }
        )
    budget = context_budget or effective_context_budget(settings)
    reserve = output_reserve_tokens or output_reserve(settings)
    request_tools = {} if force_summary else visible_tools
    fit = fit_existing_messages(
        request_messages,
        tools=request_tools,
        max_tokens=budget,
        output_reserve_tokens=reserve,
    )
    request_options: dict[str, Any] = {
        "model": settings.model,
        "messages": fit.messages,
        "tools": (
            tool_schemas(request_tools) if model_tools_enabled(settings) else []
        ),
        "temperature": 0,
        "max_tokens": reserve,
    }
    apply_model_options(settings, request_options)
    if supports_parallel_tool_calls(settings.model):
        # 允许同一轮返回多个工具调用；不支持的网关会被 _request_stream 自动回退
        request_options["parallel_tool_calls"] = True
    model_started_at = time.perf_counter()
    writer = SnapshotWriter(
        lambda kind, text: repo.append_event(run_id, kind, {"content": text})
    )
    try:
        try:
            turn = run_model_turn(
                client,
                request_options,
                settings=settings,
                on_content=lambda text: writer.submit("assistant_delta", text),
                on_reasoning=lambda text: writer.submit("assistant_thinking", text),
                should_stop=lambda: repo.is_cancel_requested(run_id),
                on_fallback=lambda primary, fallback: repo.append_event(
                    run_id,
                    "model_fallback",
                    {"primary": primary, "fallback": fallback},
                ),
            )
        except StreamAborted:
            raise AgentCancelled("运行已被取消") from None
    finally:
        writer.close()
    model_elapsed_ms = int((time.perf_counter() - model_started_at) * 1000)

    usage = usage_from_usage(
        turn.usage, messages=state_messages, completion_text=turn.content
    )
    call_cost = usage_cost(usage, limits)
    configurable = config.get("configurable") or {}
    repo.record_usage(
        run_id=run_id,
        session_id=configurable.get("session_id"),
        model=settings.model,
        latency_ms=int((time.perf_counter() - started_at) * 1000),
        cost_usd=call_cost,
        **usage,
    )
    prompt_tokens = (
        usage["prompt_tokens"]
        if usage.get("usage_source") == "provider" and usage.get("prompt_tokens")
        else fit.prompt_tokens
    )
    run_budget.add_usage(usage, limits)
    run_budget.add_elapsed(time.perf_counter() - started_at)
    repo.append_event(
        run_id,
        "context_usage",
        {
            "model": settings.model,
            "prompt_tokens": int(prompt_tokens),
            "budget_tokens": int(budget),
            "window_tokens": int(getattr(settings, "model_context_window", 0) or 0),
            "percent": round(min(100.0, prompt_tokens / max(1, budget) * 100), 1),
            "dropped_turns": fit.dropped_turns,
            "folded_results": fit.folded_results,
            "truncated_results": fit.truncated_results,
            "trimmed": fit.trimmed,
            "run_tokens": run_budget.total_tokens,
            "run_cost_usd": round(run_budget.cost_usd, 6),
            "run_active_seconds": round(run_budget.active_seconds, 1),
            "visible_tools": sorted(str(name) for name in visible_tools),
        },
    )
    message = {
        "role": "assistant",
        "content": turn.content or None,
        "tool_calls": [] if force_summary else turn.tool_calls,
    }
    step_tools = [
        str(call.get("function", {}).get("name") or "")
        for call in message["tool_calls"]
        if str(call.get("function", {}).get("name") or "") != UPDATE_PLAN_TOOL
    ]
    if step_tools:
        repo.append_event(
            run_id,
            "agent_step",
            {
                "step": steps,
                "narration": (turn.content or "").strip()[:800],
                "reasoning_chars": len(turn.reasoning or ""),
                "elapsed_ms": model_elapsed_ms,
                "tools": step_tools,
            },
        )
    return {
        "messages": state_messages + [message],
        "steps": steps,
        "budget": run_budget.as_dict(),
    }


def _normalize_plan_items(raw_items: Any) -> list[dict[str, str]]:
    if not isinstance(raw_items, list) or not raw_items:
        return []
    items: list[dict[str, str]] = []
    seen_in_progress = False
    for index, raw in enumerate(raw_items[:8]):
        if not isinstance(raw, dict):
            continue
        title = str(raw.get("title") or "").strip()[:200]
        if not title:
            continue
        status = str(raw.get("status") or "pending")
        if status not in {"pending", "in_progress", "completed"}:
            status = "pending"
        if status == "in_progress":
            if seen_in_progress:
                status = "pending"
            else:
                seen_in_progress = True
        items.append(
            {"id": f"item-{index + 1}", "title": title, "status": status}
        )
    return items


def _apply_plan_update(
    repo,
    run_id: str,
    raw_arguments: str | None,
    *,
    step: int,
) -> ToolExecution:
    try:
        arguments = json.loads(raw_arguments or "{}")
    except json.JSONDecodeError:
        return failed("待办参数不是合法 JSON", error_code="invalid_json")
    if not isinstance(arguments, dict):
        return failed("待办参数必须是 JSON 对象", error_code="invalid_json")
    raw_items = arguments.get("items")
    if not isinstance(raw_items, list) or not raw_items:
        return failed("待办清单至少需要一项", error_code="invalid_arguments")

    items = _normalize_plan_items(raw_items)
    if not items:
        return failed("待办清单至少需要一项有效步骤", error_code="invalid_arguments")

    repo.append_event(run_id, "plan_updated", {"step": step, "items": items})
    completed = sum(1 for item in items if item["status"] == "completed")
    active = next(
        (item["title"] for item in items if item["status"] == "in_progress"),
        None,
    )
    summary = f"待办已更新：{completed}/{len(items)} 已完成"
    if active:
        summary += f"；当前：{active}"
    return ToolExecution(True, summary)


def _plan_gated_tool(tool: Tool | None) -> bool:
    if tool is None:
        return False
    return (
        tool.name == AGENT_DELEGATION_TOOL
        or not tool.read_only
        or tool.destructive
        or tool.requires_approval
    )


def _execute_tools_node(
    state,
    config,
    *,
    client,
    settings,
    catalog,
    repo,
    permission_mode="auto",
    embedder=None,
    model_locked=False,
    context_store=None,
    budget_limits=None,
    unattended=False,
):
    run_id = config["configurable"]["thread_id"]
    session_id = config["configurable"].get("session_id")
    messages = list(state["messages"])
    loaded_tools = list(state.get("loaded_tools") or [])
    all_tools = catalog.all()
    limits = budget_limits or RunBudgetLimits.from_settings(settings)
    run_budget = RunBudgetState.from_mapping(state.get("budget"))
    # 本次运行是否已读到"含指令的不可信内容"：决定后续写操作要不要重新审批。
    tainted = trust.run_tainted(repo, run_id)
    assistant = messages[-1]
    if session_id and assistant.get("tool_calls"):
        first_call_id = str(assistant["tool_calls"][0].get("id") or "")
        repo.append_session_event(
            session_id,
            kind="tool_call",
            role="assistant",
            content=json.dumps(assistant.get("tool_calls"), ensure_ascii=False),
            run_id=run_id,
            call_id=first_call_id or None,
            payload={
                "tool_calls": assistant.get("tool_calls"),
                "assistant_content": assistant.get("content"),
            },
        )
    for call in assistant.get("tool_calls") or []:
        if repo.is_cancel_requested(run_id):
            raise AgentCancelled("运行已被取消")
        name = call["function"]["name"]
        arguments_raw = call["function"].get("arguments") or ""
        tool_obj: Tool | None = all_tools.get(name)
        repo.append_event_deduped(
            run_id, "tool_call", {"id": call["id"], "name": name, "arguments": arguments_raw}
        )
        budget_reasons = run_budget.reasons(limits)
        tool_started = time.perf_counter()
        if budget_reasons:
            result = failed(
                "运行预算已用尽，未执行该工具：" + "；".join(budget_reasons),
                error_class=BUDGET,
                error_code="budget_exhausted",
            )
        elif name == UPDATE_PLAN_TOOL and plan_gate_required(repo, session_id):
            problems = (
                ["工具不存在"]
                if tool_obj is None
                else validate_arguments(
                    tool_obj, _parse_arguments(arguments_raw), settings
                )
            )
            if problems:
                result = failed(
                    "参数校验失败：" + "；".join(problems),
                    error_code="invalid_arguments",
                )
            else:
                def execute_plan(child_arguments, _child_settings):
                    outcome = _apply_plan_update(
                        repo,
                        run_id,
                        json.dumps(child_arguments, ensure_ascii=False),
                        step=int(state.get("steps") or 0),
                    )
                    if not outcome.ok:
                        raise RuntimeError(outcome.content)
                    items = _normalize_plan_items(child_arguments.get("items"))
                    if session_id:
                        mark_plan_approved(repo, session_id, items)
                    return outcome.content

                result = _gated_call(
                    call,
                    tool_obj,
                    run_id=run_id,
                    repo=repo,
                    settings=settings,
                    runner=execute_plan,
                    permission_mode=permission_mode,
                    unattended=unattended,
                )
        elif name == UPDATE_PLAN_TOOL:
            result = _apply_plan_update(
                repo,
                run_id,
                arguments_raw,
                step=int(state.get("steps") or 0),
            )
        elif name == COMPLETE_GOAL_TOOL:
            problems = (
                ["工具不存在"]
                if tool_obj is None
                else validate_arguments(
                    tool_obj, _parse_arguments(arguments_raw), settings
                )
            )
            if problems:
                result = failed(
                    "参数校验失败：" + "；".join(problems),
                    error_code="invalid_arguments",
                )
            else:
                arguments = _parse_arguments(arguments_raw)
                summary = str(arguments.get("summary") or "").strip()[:2000]
                evidence = str(arguments.get("evidence") or "").strip()[:4000]
                repo.append_event(
                    run_id,
                    "goal_completed",
                    {"summary": summary, "evidence": evidence},
                )
                mark_goal_completed(repo, session_id, summary)
                result = ToolExecution(True, f"目标已完成：{summary}")
        elif plan_gate_required(repo, session_id) and _plan_gated_tool(
            all_tools.get(name)
        ):
            result = failed(
                "计划尚未审批：请先调用 update_plan 提交计划，等待用户批准后再执行写操作。",
                error_class=POLICY,
                error_code="plan_not_approved",
            )
        elif name == TOOL_SEARCH_NAME:
            result = dispatch_tool_call(
                name,
                arguments_raw,
                tools={TOOL_SEARCH_NAME: catalog.search_tool()},
                settings=settings,
            )
            if result.ok:
                try:
                    matched = json.loads(result.content).get("matched") or []
                except json.JSONDecodeError:
                    matched = []
                for item in matched:
                    tool_name = str(item.get("name") or "")
                    if tool_name and tool_name not in loaded_tools:
                        loaded_tools.append(tool_name)
        else:
            tool = all_tools.get(name)
            tool_obj = tool
            if tool is None:
                result = dispatch_tool_call(
                    name, arguments_raw, tools=all_tools, settings=settings
                )
            else:
                arguments = _parse_arguments(arguments_raw)
                lease = None
                lease_scope = build_lease_scope(
                    tool, arguments, permission_mode=permission_mode
                )
                find_lease = getattr(repo, "find_active_lease", None)
                if (
                    lease_scope
                    and session_id
                    and not unattended
                    and callable(find_lease)
                ):
                    lease = find_lease(session_id, lease_scope)
                decision = evaluate_tool_call(
                    tool,
                    arguments,
                    permission_mode=permission_mode,
                    settings=settings,
                    unattended=unattended,
                    lease_id=lease.id if lease is not None else None,
                    tainted=tainted,
                )
                if lease is not None and decision.code == "lease_active":
                    repo.touch_lease(lease.id)
                policy_event = decision.metadata.get("policy")
                if isinstance(policy_event, dict):
                    repo.append_event_deduped(
                        run_id,
                        "policy_decision",
                        {
                            "id": call.get("id"),
                            "call_id": call.get("id"),
                            **policy_event,
                        },
                    )
                if decision.effect == "deny":
                    repo.append_event(
                        run_id,
                        "permission_decision",
                        {
                            "tool": tool.name,
                            "call_id": call.get("id"),
                            "arguments": command_preview(arguments),
                            **decision.as_event(),
                        },
                    )
                    result = failed(
                        f"权限拒绝：{decision.reason}",
                        error_class=POLICY,
                        error_code=decision.code,
                    )
                elif tool.executor == "client":
                    problems = validate_arguments(tool, arguments, settings)
                    if problems:
                        result = failed(
                            "参数校验失败：" + "；".join(problems),
                            error_code="invalid_arguments",
                        )
                    else:
                        result = _client_call(call, tool)
                elif name == CHECK_SUBAGENT_TOOL:
                    problems = validate_arguments(tool, arguments, settings)
                    if problems:
                        result = failed(
                            "参数校验失败：" + "；".join(problems),
                            error_code="invalid_arguments",
                        )
                    else:
                        result = check_background_subagent(
                            arguments, repo=repo, run_id=run_id
                        )
                elif name == AGENT_DELEGATION_TOOL:
                    problems = validate_arguments(tool, arguments, settings)
                    if problems:
                        result = failed(
                            "参数校验失败：" + "；".join(problems),
                            error_code="invalid_arguments",
                        )
                    else:
                        background = bool(arguments.get("background"))

                        def execute_child(child_arguments, _child_settings):
                            outcome = run_subagent_task(
                                child_arguments,
                                repo=repo,
                                settings=settings,
                                client=client,
                                tools=all_tools,
                                run_id=run_id,
                                session_id=session_id,
                                embedder=embedder,
                                model_locked=model_locked,
                                on_event=lambda kind, payload: repo.append_event(
                                    run_id, kind, payload
                                ),
                                budget_state=run_budget,
                                budget_limits=limits,
                            )
                            if not outcome.ok:
                                raise RuntimeError(outcome.content)
                            return outcome.content

                        def execute_background(child_arguments, _child_settings):
                            outcome = dispatch_background_subagent(
                                child_arguments,
                                repo=repo,
                                run_id=run_id,
                            )
                            if not outcome.ok:
                                raise RuntimeError(outcome.content)
                            return outcome.content

                        runner = execute_background if background else execute_child
                        if decision.effect == "ask":
                            result = _gated_call(
                                call,
                                tool,
                                run_id=run_id,
                                repo=repo,
                                settings=settings,
                                runner=runner,
                                permission_mode=permission_mode,
                                unattended=unattended,
                            )
                        else:
                            try:
                                result = ToolExecution(
                                    True, runner(arguments, settings)
                                )
                            except Exception as exc:
                                result = failed(
                                    f"子智能体执行失败：{exc}",
                                    error_class=classify_exception(exc),
                                    error_code=type(exc).__name__,
                                )
                elif decision.effect == "ask":
                    with tool_output_scope(repo, run_id, str(call.get("id") or "")):
                        result = _gated_call(
                            call,
                            tool,
                            run_id=run_id,
                            repo=repo,
                            settings=settings,
                            permission_mode=permission_mode,
                            unattended=unattended,
                        )
                else:
                    with tool_output_scope(repo, run_id, str(call.get("id") or "")):
                        result = dispatch_tool_call(
                            name, arguments_raw, tools=all_tools, settings=settings
                        )
        if not budget_reasons:
            run_budget.add_elapsed(time.perf_counter() - tool_started)
            if name != UPDATE_PLAN_TOOL:
                run_budget.add_tool_calls()
        stored = None
        if context_store is not None and session_id:
            stored = context_store.archive(
                session_id=session_id,
                run_id=run_id,
                call_id=str(call["id"]),
                content=result.content,
                label=name,
            )
            if stored.truncated and READ_CONTEXT_REF_TOOL not in all_tools:
                ref_tools = build_context_tools(
                    repo,
                    context_store,
                    session_id,
                    has_history=False,
                    has_refs=True,
                    run_id=run_id,
                )
                ref_tool = ref_tools.get(READ_CONTEXT_REF_TOOL)
                if ref_tool is not None:
                    catalog.add_tool(ref_tool)
                    all_tools[READ_CONTEXT_REF_TOOL] = ref_tool
        event_content = stored.event_content if stored is not None else result.content
        repo.append_event_deduped(
            run_id,
            "tool_result",
            {
                "id": call["id"],
                "name": name,
                "ok": result.ok,
                "content": event_content,
                "error_class": result.error_class,
                "error_code": result.error_code,
                "ref": stored.ref if stored is not None else None,
                "size_bytes": stored.size_bytes if stored is not None else len(result.content),
                "truncated": stored.truncated if stored is not None else False,
            },
        )
        if session_id:
            repo.append_session_event(
                session_id,
                kind="tool_result",
                role="tool",
                content=event_content,
                run_id=run_id,
                call_id=str(call["id"]),
                tool_name=name,
                payload={
                    "call_id": str(call["id"]),
                    "tool_name": name,
                    "ok": result.ok,
                    "error_class": result.error_class,
                    "error_code": result.error_code,
                    "ref": stored.ref if stored is not None else None,
                    "size_bytes": stored.size_bytes
                    if stored is not None
                    else len(result.content),
                    "truncated": stored.truncated if stored is not None else False,
                },
            )
        model_content = result.content
        if stored is not None and stored.truncated:
            model_content = (
                event_content
                + f"\n\n[完整工具结果已存档，ref={stored.ref}，"
                "需要细节时调用 read_context_ref]"
            )
        # 只标注"工具真实产出的内容"：校验失败/权限拒绝/执行异常是我们自己的文案，
        # 不含被检查系统的原文，标注只会制造噪声。
        if tool_obj is not None and result.ok:
            trust_level = trust.content_trust_for(tool_obj)
            if trust_level == trust.UNTRUSTED and model_content.strip():
                hits = trust.scan_instructions(model_content)
                if hits:
                    repo.append_event_deduped(
                        run_id,
                        trust.UNTRUSTED_EVENT,
                        {
                            "id": call["id"],
                            "tool": name,
                            "source": tool_obj.source,
                            "rules": list(hits),
                            "summary": "；".join(trust.rule_descriptions(hits)),
                            "chars": len(model_content),
                        },
                    )
                    tainted = True
                model_content = trust.wrap_untrusted(
                    model_content,
                    tool=name,
                    source=tool_obj.source,
                    flagged=bool(hits),
                )
        messages.append(
            {"role": "tool", "tool_call_id": call["id"], "content": model_content}
        )
    return {
        "messages": messages,
        "loaded_tools": loaded_tools,
        "budget": run_budget.as_dict(),
    }


def _gated_call(
    call,
    tool: Tool,
    *,
    run_id: str,
    repo,
    settings: Settings,
    runner=None,
    permission_mode: str = "auto",
    unattended: bool = False,
) -> ToolExecution:
    """写操作：先校验（不通过则直接拒绝、不产生审批）→ 中断等待审批 → 恢复后执行。"""
    del run_id
    arguments = _parse_arguments(call["function"].get("arguments"))
    problems = validate_arguments(tool, arguments, settings)
    if problems:
        return failed(
            "参数校验失败：" + "；".join(problems), error_code="invalid_arguments"
        )

    decision = interrupt(
        {
            "kind": "approval_required",
            "call_id": call["id"],
            "tool": tool.name,
            "arguments": arguments,
        }
    )
    return _execute_approved(
        call,
        tool,
        decision,
        repo=repo,
        settings=settings,
        runner=runner,
        permission_mode=permission_mode,
        unattended=unattended,
    )


def _client_call(call, tool: Tool) -> ToolExecution:
    arguments = _parse_arguments(call["function"].get("arguments"))
    decision = interrupt(
        {
            "kind": "client_tool",
            "call_id": call["id"],
            "tool": tool.name,
            "arguments": arguments,
        }
    )
    if not isinstance(decision, dict) or "client_tool_result" not in decision:
        return failed("客户端工具未返回结果", error_code="client_tool_empty")
    return ToolExecution(
        not bool(decision.get("is_error")),
        str(decision.get("client_tool_result") or ""),
    )


def _execute_approved(
    call,
    tool: Tool,
    decision: Any,
    *,
    repo,
    settings: Settings,
    runner=None,
    permission_mode: str = "auto",
    unattended: bool = False,
) -> ToolExecution:
    """依据审批记录执行写操作；任何异常路径都不重复执行。"""
    approval_id = ""
    if isinstance(decision, dict):
        approval_id = str(decision.get("approval_id") or "")
    approval = repo.get_approval(approval_id) if approval_id else None
    if approval is None or approval.call_id != call["id"]:
        return failed("审批记录不匹配，操作未执行", error_class=POLICY, error_code="approval_mismatch")

    if approval.status == "rejected":
        return failed(
            "操作已被用户拒绝；不要再尝试，请向用户说明或给出替代方案",
            error_class=POLICY,
            error_code="approval_rejected",
        )
    if approval.status == "executed":
        return ToolExecution(
            True, f"操作已完成（重复请求返回历史结果）：{approval.result_content or ''}"
        )
    if approval.status == "failed":
        return failed(
            f"操作执行失败：{approval.result_content or '未知原因'}",
            error_class=PERMANENT,
            error_code="approval_failed",
        )
    if approval.status == "executing":
        return failed(
            "操作状态未知（可能正在执行或已完成），请先核验目标服务状态，不要重复执行",
            error_code="approval_unknown",
        )
    if approval.status != "approved":
        return failed("审批状态异常，操作未执行，需要重新审批", error_class=POLICY)

    # 参数绑定校验：实际执行的参数必须与审批时完全一致
    arguments = _parse_arguments(call["function"].get("arguments"))
    if arguments != approval.arguments:
        return failed("参数与审批记录不一致，需要重新审批", error_class=POLICY)
    if repo.is_approval_expired(approval.id):
        repo.expire_approval(approval.id)
        return failed("审批已过期，需要重新审批", error_class=POLICY, error_code="approval_expired")

    recheck_ctx = PolicyContext(
        settings=settings,
        permission_mode=permission_mode,
        unattended=unattended,
        repo=repo,
    )
    if revalidation_available(tool, recheck_ctx):
        effective_mode = stricter_mode(
            str(getattr(approval, "mode_at_creation", None) or permission_mode),
            permission_mode,
        )
        if tool.required_mode and effective_mode != tool.required_mode:
            reason = (
                tool.required_mode_approval_reason
                or f"{tool.required_mode_reason}，操作未执行"
            )
            repo.fail_approval(approval.id, reason)
            return failed(reason, error_class=POLICY, error_code="mode_changed")
        current = revalidate_policy(
            tool,
            arguments,
            PolicyContext(
                settings=settings,
                permission_mode=effective_mode,
                unattended=unattended,
                repo=repo,
            ),
        )
        if current is not None and current.effect == "deny":
            reason = f"策略已变化，操作未执行：{current.reason}"
            repo.fail_approval(approval.id, reason)
            return failed(reason, error_class=POLICY, error_code="policy_changed")
        if unattended and current is not None and current.effect != "allow":
            reason = "无人值守运行不允许需要审批的操作"
            repo.fail_approval(approval.id, reason)
            return failed(reason, error_class=POLICY, error_code="unattended")
        if current is not None and current.effect == "ask":
            approved_rules = {
                str(item.get("rule_id"))
                for item in (approval.policy_rules or [])
                if isinstance(item, dict)
            }
            current_rules = set(current.rule_ids)
            if not current_rules <= approved_rules:
                reason = "策略已变化，出现审批时未展示的规则，需要重新审批"
                repo.fail_approval(approval.id, reason)
                return failed(reason, error_class=POLICY, error_code="policy_rules_changed")

    # 原子认领执行权，防止并发/重放导致重复执行
    if not repo.claim_approval_for_execution(approval.id):
        return failed(
            "操作正在执行或已完成，请先核验目标服务状态",
            error_code="approval_in_flight",
        )
    try:
        content = (runner or tool.runner)(arguments, settings)
    except Exception as exc:
        repo.finish_approval_execution(approval.id, ok=False, result_content=str(exc))
        # 审批过的写操作已经执行过一次，这里绝不能再重试，只如实报告
        return failed(
            f"执行失败：{exc}",
            error_class=classify_exception(exc),
            error_code=type(exc).__name__,
        )
    repo.finish_approval_execution(approval.id, ok=True, result_content=content)
    return ToolExecution(True, content)


def build_agent_graph(
    *,
    client,
    settings: Settings,
    tools,
    repo,
    checkpointer,
    max_iterations: int = 12,
    catalog: ToolCatalog | None = None,
    permission_mode: str = "auto",
    embedder=None,
    model_locked: bool = False,
    context_budget: int | None = None,
    output_reserve_tokens: int | None = None,
    context_store=None,
    budget_limits: RunBudgetLimits | None = None,
    unattended: bool = False,
    static_tools=None,
):
    """构建可中断/恢复的 Agent 执行图；checkpointer 决定状态存储位置。"""
    catalog = catalog or ToolCatalog(tools)
    graph = StateGraph(AgentState)

    def call_model(state, config):
        return _call_model_node(
            state,
            config,
            client=client,
            settings=settings,
            catalog=catalog,
            repo=repo,
            max_iterations=max_iterations,
            context_budget=context_budget,
            output_reserve_tokens=output_reserve_tokens,
            budget_limits=budget_limits,
            static_tools=static_tools,
        )

    def execute_tools(state, config):
        return _execute_tools_node(
            state,
            config,
            client=client,
            settings=settings,
            catalog=catalog,
            repo=repo,
            permission_mode=permission_mode,
            embedder=embedder,
            model_locked=model_locked,
            context_store=context_store,
            budget_limits=budget_limits,
            unattended=unattended,
        )

    graph.add_node("call_model", call_model)
    graph.add_node("execute_tools", execute_tools)
    graph.add_edge(START, "call_model")
    graph.add_conditional_edges(
        "call_model", _route_after_model, {"tools": "execute_tools", "end": END}
    )
    graph.add_edge("execute_tools", "call_model")
    return graph.compile(checkpointer=checkpointer)
