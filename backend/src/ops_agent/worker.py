"""独立 Worker：认领 queued 运行并执行（同一会话由认领 SQL 保证串行）。"""

from __future__ import annotations

import atexit
import dataclasses
import faulthandler
import os
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from typing import Any

from core.checkpointer import open_checkpointer
from ops_agent.config import Settings, load_settings_env
from core.context_engine import effective_context_budget
from core.context_store import ContextStore
from core.custom_tools import CustomToolService
from core.db import init_db, make_engine, make_session_factory
from core.embedding import EmbeddingError, build_embedding_client
from core.executor import execute_run
from ops_agent.experts import seed_experts, upgrade_builtin_expert_tools
from core.llm import build_chat_client
from core.mcp_client import McpManager
from core.mcp_service import allowed_mcp_server_ids
from core.notifications import (
    NotificationService,
    format_failure_report,
    format_schedule_report,
)
from core.project_memory import process_memory_jobs
from ops_agent.repo import SqlRepository
from ops_agent.shell_policy import command_outside_roots, suggested_root
from core.redaction import install_log_redaction, redact_text
from core.run_context import run_scope
from core.scheduled_tasks import tick as scheduled_tick
from core.task_state import get_or_build_task_state
from core.secret_store import SecretBox
from core.session_context import compact_session_context
from ops_agent.settings_service import ConfigurationError, SettingsService
from core.storage import ensure_database_url
from core.tool_catalog import ToolCatalog
from ops_agent.tools import build_registry
from agent_ext_workspace.workspaces import WorkspaceError, workspace_folders

GOAL_CONTINUE_QUESTION = (
    "继续完成当前目标。先核对目标、验收标准和已有证据；"
    "只补未完成的部分。目标满足后调用 complete_goal 并附上验证证据。"
)

AUTO_CONTINUE_QUESTION = (
    "继续完成上一个任务。请从上次中断处继续，避免重复已经完成的步骤；"
    "如果当前信息已经足够，请直接给出最终结论。"
)
_ACTIVE_RUN_STATUSES = (
    "queued",
    "running",
    "waiting_approval",
    "waiting_client_tool",
)


def _log_notification_results(results: list[dict[str, object]]) -> None:
    for item in results:
        if item.get("ok"):
            print(f"[notify] 已发送到 {item.get('name')}", flush=True)
        else:
            print(
                f"[notify] 发送到 {item.get('name')} 失败：{item.get('error')}",
                flush=True,
            )


def _approved_path_grants(
    repo: SqlRepository, run_id: str, settings: Settings
) -> tuple[tuple[str, str], ...]:
    """本次运行中已人工批准的越界目录，仅在当前运行内放行。"""
    lister = getattr(repo, "list_approvals", None)
    if not callable(lister):
        return ()
    try:
        approvals = lister(run_id)
    except Exception:
        return ()
    grants: list[tuple[str, str]] = []
    for approval in approvals:
        if getattr(approval, "status", "") != "approved":
            continue
        if getattr(approval, "tool_name", "") != "run_command":
            continue
        arguments = getattr(approval, "arguments", None) or {}
        host = str(arguments.get("host") or "")
        command = str(arguments.get("command") or "")
        if not host or not command:
            continue
        try:
            outside = command_outside_roots(command, settings, host)
        except ValueError:
            continue
        for path in outside:
            root = suggested_root(command, path)
            if root and root != "/" and (host, root) not in grants:
                grants.append((host, root))
    return tuple(grants)


def expire_stale_approvals(repo: SqlRepository) -> int:
    """审批超时后结束对应运行，避免一直停在「等待审批」。"""
    now = datetime.now(timezone.utc)
    expired = 0
    for run in repo.list_runs_by_status("waiting_approval"):
        stale = [
            approval
            for approval in repo.list_approvals(run.id)
            if approval.status == "pending" and approval.expires_at <= now
        ]
        if not stale:
            continue
        for approval in stale:
            repo.expire_approval(approval.id)
        repo.append_event(
            run.id,
            "error",
            {"message": "审批已过期，运行已停止；请重新发起任务"},
        )
        repo.finish_run(
            run.id,
            status="failed",
            error="审批已过期，需要重新审批",
        )
        expired += 1
    return expired


def fail_stalled_runs(repo: SqlRepository, *, stale_seconds: float) -> int:
    """终止长时间没有任何进展的 running 运行，避免永久卡住。

    正常的模型/工具调用都有超时（模型 120s、命令最长 120s），
    超过阈值仍无新事件说明执行链路卡死；这里兜底收尾并打印线程栈便于定位。
    """
    if stale_seconds <= 0:
        return 0
    now = datetime.now(timezone.utc)
    failed = 0
    for run in repo.list_runs_by_status("running"):
        latest = getattr(repo, "latest_event_at", None)
        last_at = latest(run.id) if callable(latest) else None
        if last_at is None:
            events = repo.list_events(run.id)
            last_at = (
                getattr(events[-1], "created_at", None) if events else None
            )
        if last_at is None:
            last_at = getattr(run, "started_at", None) or getattr(
                run, "created_at", None
            )
        if last_at is None:
            continue
        if last_at.tzinfo is None:
            last_at = last_at.replace(tzinfo=timezone.utc)
        idle = (now - last_at).total_seconds()
        if idle < stale_seconds:
            continue
        minutes = max(1, int(stale_seconds // 60))
        message = f"运行超过 {minutes} 分钟没有新的进展，已自动停止"
        try:
            repo.append_event(run.id, "error", {"message": message})
            repo.finish_run(run.id, status="failed", error=message)
        except Exception:
            print(
                f"[worker] 终止卡住运行 {run.id} 失败：\n{traceback.format_exc()}",
                flush=True,
            )
            continue
        failed += 1
        print(
            f"[worker] 运行 {run.id} 已 {int(idle)}s 无进展，判定卡死并停止；"
            "线程栈如下：",
            flush=True,
        )
        try:
            faulthandler.dump_traceback(all_threads=True)
        except Exception:
            pass
    return failed


def _watchdog_loop(repo: SqlRepository, stale_seconds: float) -> None:
    while True:
        try:
            fail_stalled_runs(repo, stale_seconds=stale_seconds)
        except Exception:
            print(
                f"[worker] 检查卡住运行失败，稍后重试：\n{traceback.format_exc()}",
                flush=True,
            )
        time.sleep(20.0)


def _after_run(repo: SqlRepository, notifier: NotificationService, run_id: str) -> None:
    run = repo.get_run(run_id)
    if run is None or run.status not in ("succeeded", "failed", "cancelled"):
        return
    task = (
        repo.get_scheduled_task(run.scheduled_task_id)
        if getattr(run, "scheduled_task_id", None)
        else None
    )
    finished_at = run.finished_at or datetime.now(timezone.utc)
    if task is not None:
        repo.update_scheduled_task(
            task.id,
            last_status=run.status,
            last_finished_at=finished_at,
            last_error=redact_text(run.error) if run.error else None,
        )
        workspace = (
            repo.get_workspace(task.workspace_id) if task.workspace_id else None
        )
        title, content = format_schedule_report(
            task_name=task.name,
            status=run.status,
            workspace_name=workspace.name if workspace is not None else None,
            project_alias=task.project_alias,
            answer=run.answer,
            error=redact_text(run.error) if run.error else None,
            run_id=run.id,
            finished_at=finished_at,
        )
        _log_notification_results(
            notifier.notify(
                "schedule",
                title=title,
                content=content,
                channel_ids=list(task.notification_channel_ids or []),
            )
        )
        return
    if run.status != "failed":
        return
    session = repo.get_session(run.session_id)
    title, content = format_failure_report(
        session_title=getattr(session, "title", None),
        question=run.question,
        error=redact_text(run.error) if run.error else None,
        run_id=run.id,
        finished_at=finished_at,
    )
    _log_notification_results(
        notifier.notify("run_failed", title=title, content=content)
    )


def _has_active_run(
    repo: SqlRepository, session_id: str, *, exclude_run_id: str | None = None
) -> bool:
    return any(
        run.id != exclude_run_id and run.status in _ACTIVE_RUN_STATUSES
        for run in repo.list_runs(session_id)
    )


def _budget_event(repo: SqlRepository, run_id: str):
    return next(
        (
            event
            for event in repo.list_events(run_id)
            if event.kind == "budget_exceeded"
        ),
        None,
    )


def _budget_needs_compaction(repo: SqlRepository, run_id: str, reasons: list[str]) -> bool:
    text = " ".join(str(item) for item in reasons).lower()
    if "token" in text or "上下文" in text or "context" in text:
        return True
    # 轮数/时长/工具次数停止时上下文可能仍很小；只有接近上限才压缩。
    for event in reversed(repo.list_events(run_id)):
        if event.kind != "context_usage":
            continue
        try:
            return float(event.payload.get("percent") or 0) >= 85
        except (TypeError, ValueError):
            return False
    return False


def _maybe_goal_continue(
    repo: SqlRepository,
    run_id: str,
    *,
    settings: Settings,
) -> object | None:
    """目标模式：本轮成功但目标未完成时，自动创建下一轮。"""
    del settings
    run = repo.get_run(run_id)
    if run is None or run.status != "succeeded":
        return None
    if getattr(run, "scheduled_task_id", None):
        return None
    session = repo.get_session(run.session_id)
    if session is None or not bool(getattr(session, "goal_mode", False)):
        return None
    if _has_active_run(repo, run.session_id, exclude_run_id=run.id):
        return None
    state = get_or_build_task_state(repo, run.session_id)
    if state.goal_status == "completed":
        return None
    max_rounds = int(getattr(session, "goal_max_rounds", 10) or 10)
    rounds = int(getattr(state, "goal_rounds", 0) or 0)
    if rounds >= max_rounds:
        repo.save_task_state(
            session.id,
            goal_status="paused",
            goal_rounds=rounds,
            goal_max_rounds=max_rounds,
        )
        repo.append_event(
            run.id,
            "goal_max_rounds",
            {"rounds": rounds, "max_rounds": max_rounds},
        )
        return None
    if _has_active_run(repo, run.session_id, exclude_run_id=run.id):
        return None
    continuation = repo.create_run(
        run.session_id,
        GOAL_CONTINUE_QUESTION,
        agent_version_id=getattr(run, "agent_version_id", None),
        auto_continue=True,
        record_user_message=False,
    )
    rounds += 1
    repo.save_task_state(
        session.id,
        goal_status="running",
        goal_rounds=rounds,
        goal_max_rounds=max_rounds,
    )
    repo.append_event(
        run.id,
        "goal_continue",
        {
            "run_id": continuation.id,
            "round": rounds,
            "max_rounds": max_rounds,
        },
    )
    print(
        f"[worker] 目标模式续跑第 {rounds}/{max_rounds} 轮："
        f"{run.id} → {continuation.id}",
        flush=True,
    )
    return continuation


def _maybe_auto_continue(
    repo: SqlRepository,
    run_id: str,
    *,
    settings: Settings,
    client: object,
) -> object | None:
    """预算停止后：压缩上下文，并为一个用户 Run 自动续跑一次。"""
    run = repo.get_run(run_id)
    if run is None or run.status != "succeeded":
        return None
    if getattr(run, "auto_continue", False) or getattr(
        run, "scheduled_task_id", None
    ):
        return None
    budget_event = _budget_event(repo, run.id)
    if budget_event is None:
        return None
    if _has_active_run(repo, run.session_id, exclude_run_id=run.id):
        return None

    reasons = list(budget_event.payload.get("reasons") or [])
    needs_compaction = _budget_needs_compaction(repo, run.id, reasons)
    if needs_compaction:
        try:
            result = compact_session_context(
                repo,
                run.session_id,
                budget_tokens=effective_context_budget(settings),
                model_window=int(getattr(settings, "model_context_window", 0) or 0),
                client=client,
                settings=settings,
                manual=False,
            )
            print(
                f"[worker] 预算停止后已自动压缩上下文："
                f"{result['before_tokens']} → {result['after_tokens']} tokens",
                flush=True,
            )
        except ValueError:
            # 没有新增事件可压缩（例如上一轮已覆盖全部上下文）
            pass
        except Exception:
            print(
                f"[worker] 预算停止后自动压缩失败，仍继续一次：\n{traceback.format_exc()}",
                flush=True,
            )

    if _has_active_run(repo, run.session_id, exclude_run_id=run.id):
        return None
    continuation = repo.create_run(
        run.session_id,
        AUTO_CONTINUE_QUESTION,
        agent_version_id=getattr(run, "agent_version_id", None),
        attachment_ids=list(getattr(run, "attachment_ids", None) or []),
        auto_continue=True,
        record_user_message=False,
    )
    repo.append_event(
        run.id,
        "auto_continue",
        {"run_id": continuation.id},
    )
    print(
        f"[worker] 预算停止后自动续跑：{run.id} → {continuation.id}",
        flush=True,
    )
    return continuation


def _run_is_read_only(run: Any) -> bool:
    return bool(
        getattr(run, "scheduled_task_id", None)
        or getattr(run, "read_only", False)
    )


def _build_wiki_embedder(settings_service: Any, settings: Settings) -> Any:
    info = settings_service.get_embedding_settings()
    if not info.get("configured"):
        return None
    key = settings_service._secret_value("secret://embedding/default/apiKey")
    if not key:
        _, _, key = settings_service._legacy_embedding()
    embed_settings = dataclasses.replace(
        settings,
        embedding_base_url=info.get("base_url"),
        embedding_model=info.get("model"),
        embedding_api_key=key,
        embedding_configured=True,
    )
    return build_embedding_client(embed_settings)


def _wiki_embed_loop(settings: Settings) -> None:
    """后台补 Wiki 向量，避免检索请求被嵌入服务拖住。"""
    from core.secret_store import SecretBox
    from ops_agent.settings_service import SettingsService

    engine = make_engine(settings)
    repo = SqlRepository(make_session_factory(engine))
    settings_service = SettingsService(repo, SecretBox())
    interval = max(
        10,
        int(os.environ.get("OPS_AGENT_WIKI_EMBED_INTERVAL_SECONDS", "30") or 30),
    )
    while True:
        started = time.monotonic()
        try:
            embedder = _build_wiki_embedder(settings_service, settings)
            if embedder is not None:
                embedded = repo.ensure_wiki_embeddings(embedder, limit=16)
                if embedded:
                    print(f"[wiki] 后台补齐 {embedded} 个块向量", flush=True)
        except Exception:
            print("[wiki] 后台补向量失败，下轮重试", flush=True)
        time.sleep(max(5.0, interval - (time.monotonic() - started)))


def _monitor_loop(settings: Settings) -> None:
    """独立监控线程：采样不受长时间 Run 影响。"""
    from core.secret_store import SecretBox
    from ops_agent.ops.connectors import sync_all_sources
    from ops_agent.ops.monitoring import escalate_alerts, sample_all_projects
    from ops_agent.settings_service import SettingsService

    engine = make_engine(settings)
    repo = SqlRepository(make_session_factory(engine))
    from ops_agent.ops.agent_transport import configure_agent_gateway

    configure_agent_gateway(repo)
    secret_box = SecretBox()
    settings_service = SettingsService(repo, secret_box)
    notifier = NotificationService(repo, secret_box)
    interval = max(10, int(settings.monitoring_interval_seconds or 60))
    while True:
        started = time.monotonic()
        try:
            result = sample_all_projects(
                repo,
                settings,
                settings_service=settings_service,
                notifier=notifier,
            )
            if result["servers"]:
                print(
                    f"[monitor] 已采样 {result['servers']} 台服务器，"
                    f"{result['transitions']} 条告警状态变化，"
                    f"{len(result['errors'])} 个错误",
                    flush=True,
                )
        except Exception:
            print(
                f"[monitor] 采样失败，稍后重试：\n{traceback.format_exc()}",
                flush=True,
            )
        try:
            synced = sync_all_sources(
                repo,
                settings,
                secret_box,
                notifier=notifier,
                settings_service=settings_service,
            )
            if synced["sources"]:
                print(
                    f"[monitor] 外部数据源 {synced['sources']} 个，"
                    f"样本 {synced['sample_count']}，"
                    f"告警变化 {synced['transitions']}，"
                    f"{len(synced['errors'])} 个错误",
                    flush=True,
                )
        except Exception:
            print(
                f"[monitor] 同步外部数据源失败，稍后重试：\n{traceback.format_exc()}",
                flush=True,
            )
        try:
            escalated = escalate_alerts(repo, settings, notifier)
            if escalated["escalated"]:
                print(
                    f"[monitor] 告警升级 {escalated['escalated']} 条",
                    flush=True,
                )
        except Exception:
            print(
                f"[monitor] 告警升级失败，稍后重试：\n{traceback.format_exc()}",
                flush=True,
            )
        elapsed = time.monotonic() - started
        time.sleep(max(1.0, interval - elapsed))


@dataclasses.dataclass
class WorkerRuntime:
    """多个执行槽共享的运行时；调度与清理只由主循环执行。"""

    repo: SqlRepository
    settings: Settings
    settings_service: SettingsService
    notifier: NotificationService
    custom_tool_service: CustomToolService
    mcp_manager: McpManager
    context_store: ContextStore
    checkpointer: object
    mcp_lock: threading.Lock = dataclasses.field(default_factory=threading.Lock)


def _execute_claimed_run(runtime: WorkerRuntime, run: object) -> None:
    """执行一条已认领的运行；所有异常都在这里收敛，不能打断调度循环。"""
    repo = runtime.repo
    settings = runtime.settings
    settings_service = runtime.settings_service
    notifier = runtime.notifier
    mcp_manager = runtime.mcp_manager
    custom_tool_service = runtime.custom_tool_service
    checkpointer = runtime.checkpointer
    print(f"[worker] 开始运行 {run.id}（会话 {run.session_id}）", flush=True)
    try:
        try:
            session = repo.get_session(run.session_id)
            provider_id = getattr(session, "model_provider_id", None)
            model_entry_id = getattr(session, "model_entry_id", None)
            permission_mode = getattr(session, "permission_mode", "auto") or "auto"
            runtime_settings = settings_service.resolve_runtime_settings(
                settings,
                provider_id=provider_id,
                model_entry_id=model_entry_id,
            )
            workspace = None
            workspace_id = getattr(session, "workspace_id", None)
            if workspace_id:
                workspace = repo.get_workspace(workspace_id)
                if workspace is None:
                    raise ConfigurationError("会话绑定的工作区不存在")
                if getattr(workspace, "archived_at", None) is not None:
                    raise ConfigurationError("会话绑定的工作区已归档")
                if not workspace.enabled:
                    raise ConfigurationError("会话绑定的工作区已停用")
                workspace_paths = []
                if getattr(workspace, "folders", None):
                    try:
                        workspace_paths = workspace_folders(workspace)
                    except WorkspaceError as exc:
                        raise ConfigurationError(str(exc)) from exc
                runtime_settings = dataclasses.replace(
                    runtime_settings,
                    knowledge_workspace_id=workspace_id,
                    local_workspace_roots=tuple(
                        {
                            "path": str(path),
                            "read": True,
                            "write": True,
                            "upload": False,
                        }
                        for path in workspace_paths
                    ),
                )
            aliases = list(getattr(session, "project_aliases", None) or [])
            if not aliases and getattr(session, "project_alias", None):
                aliases = [str(session.project_alias)]
            aliases = list(dict.fromkeys(str(item) for item in aliases if str(item)))
            if aliases:
                unauthorized = [
                    item
                    for item in aliases
                    if item not in runtime_settings.target_hosts
                ]
                if unauthorized:
                    raise ConfigurationError(
                        f"环境对应的服务器 {', '.join(unauthorized)} 未授权"
                    )
                runtime_settings = dataclasses.replace(
                    runtime_settings,
                    target_hosts=tuple(aliases),
                )
        except ConfigurationError as exc:
            repo.finish_run(run.id, status="failed", error=str(exc))
            print(f"[worker] 运行 {run.id} 未执行：{exc}", flush=True)
            try:
                _after_run(repo, notifier, run.id)
            except Exception:
                print(
                    f"[notify] 运行 {run.id} 通知失败：\n{traceback.format_exc()}",
                    flush=True,
                )
            return
        grants = _approved_path_grants(repo, run.id, runtime_settings)
        if grants:
            runtime_settings = dataclasses.replace(
                runtime_settings, command_path_grants=grants
            )
        client = build_chat_client(runtime_settings)
        try:
            embedder = build_embedding_client(runtime_settings)
        except EmbeddingError:
            embedder = None
        try:
            with runtime.mcp_lock:
                for change in mcp_manager.reload(repo.list_mcp_servers()):
                    print(f"[mcp] {change}", flush=True)
                mcp_tools = dict(mcp_manager.tools)
                mcp_tool_names = set(mcp_tools)
                mcp_names_by_server = {
                    key: list(value)
                    for key, value in mcp_manager.tool_names.items()
                }
        except Exception:
            print(
                f"[mcp] 重载 MCP 配置失败，继续使用现有进程：\n{traceback.format_exc()}",
                flush=True,
            )
            mcp_tools = dict(mcp_manager.tools)
            mcp_tool_names = set(mcp_tools)
            mcp_names_by_server = {
                key: list(value) for key, value in mcp_manager.tool_names.items()
            }
        catalog = ToolCatalog(
            build_registry(repo=repo, embedder=embedder),
            mcp_tools,
            custom_tool_service.build_runtime_tools(),
        )
        tools = catalog.all()
        extra_tools: list[str] = []
        selected_mcp = getattr(session, "mcp_server_ids", None)
        scoped_mcp_ids = allowed_mcp_server_ids(
            repo.list_mcp_servers(),
            workspace_id=getattr(session, "workspace_id", None),
            selected_ids=selected_mcp,
        )
        allowed_mcp = {
            name
            for server_id in scoped_mcp_ids
            for name in mcp_names_by_server.get(str(server_id), [])
        }
        extra_tools = sorted(name for name in allowed_mcp if name in tools)
        tools = {
            name: tool
            for name, tool in tools.items()
            if name not in mcp_tool_names or name in allowed_mcp
        }
        with run_scope(run.id, repo):
            execute_run(
                run.id,
                repo=repo,
                settings=runtime_settings,
                client=client,
                tools=tools,
                checkpointer=checkpointer,
                embedder=embedder,
                permission_mode=permission_mode,
                model_locked=bool(provider_id),
                read_only_only=_run_is_read_only(run),
                workspace=workspace,
                extra_tools=extra_tools,
            )
        try:
            requeued = repo.requeue_pending_injections(run.id)
            if requeued:
                print(
                    f"[worker] 未消费的插话已重新排队：{requeued}",
                    flush=True,
                )
        except Exception:
            print(
                f"[worker] 处理未消费插话失败：\n{traceback.format_exc()}",
                flush=True,
            )
        try:
            continuation = _maybe_auto_continue(
                repo,
                run.id,
                settings=runtime_settings,
                client=client,
            )
            if continuation is None:
                _maybe_goal_continue(
                    repo,
                    run.id,
                    settings=runtime_settings,
                )
        except Exception:
            print(
                f"[worker] 自动续跑失败：\n{traceback.format_exc()}",
                flush=True,
            )
    except Exception as exc:
        print(
            f"[worker] 运行 {run.id} 执行失败：\n{traceback.format_exc()}",
            flush=True,
        )
        current = repo.get_run(run.id)
        if current is not None and current.status == "running":
            try:
                repo.finish_run(
                    run.id,
                    status="failed",
                    error=f"worker error: {exc}"[:500],
                )
            except Exception:
                print(
                    f"[worker] 回写失败状态也失败：\n{traceback.format_exc()}",
                    flush=True,
                )
        return
    finished = repo.get_run(run.id)
    print(
        f"[worker] 运行 {run.id} 状态：{finished.status if finished else 'unknown'}",
        flush=True,
    )
    try:
        _after_run(repo, notifier, run.id)
    except Exception:
        print(
            f"[notify] 运行 {run.id} 通知失败：\n{traceback.format_exc()}",
            flush=True,
        )


def run_worker(
    *, poll_interval: float = 1.0, once: bool = False, standalone: bool = True
) -> int:
    install_log_redaction()
    load_settings_env()
    settings = ensure_database_url(Settings.from_env())
    if (
        standalone
        and (settings.storage or "").lower() in {"local", "auto"}
        and (not settings.database_url or settings.database_url.startswith("sqlite"))
    ):
        print(
            "提示：SQLite 本地模式下 Worker 独立进程会与 API 争用同一个库；"
            "建议使用 ops-agent desktop，或改用 PostgreSQL。",
            file=sys.stderr,
            flush=True,
        )
    if settings.backup_auto_cleanup:
        print(
            "[scheduler] 备份定时清理已启用："
            f"每 {max(1, int(settings.backup_auto_cleanup_interval_hours or 24))} 小时最多一次",
            flush=True,
        )
    if settings.monitoring_enabled:
        print(
            "[monitor] 监控采样已启用："
            f"每 {max(10, int(settings.monitoring_interval_seconds or 60))} 秒一次",
            flush=True,
        )

    engine = make_engine(settings)
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    repo.backfill_session_events()
    from ops_agent.ops.agent_transport import configure_agent_gateway

    configure_agent_gateway(repo)
    try:
        repo.reset_stale_memory_jobs()
    except Exception:
        print("[worker] 重置记忆任务状态失败", flush=True)
    try:
        seeded = seed_experts(repo)
        if seeded:
            print(f"[worker] 已内置 {seeded} 位专家", flush=True)
        upgraded = upgrade_builtin_expert_tools(repo)
        if upgraded:
            print(f"[worker] 已为 {upgraded} 位内置专家补充新工具", flush=True)
    except Exception:
        print(
            f"[worker] 内置专家播种失败，稍后可重启重试：\n{traceback.format_exc()}",
            flush=True,
        )
    settings_service = SettingsService(repo, SecretBox())
    notifier = NotificationService(repo, SecretBox())
    if settings.monitoring_enabled and not once:
        threading.Thread(
            target=_monitor_loop,
            args=(settings,),
            name="ops-agent-monitor",
            daemon=True,
        ).start()
    if not once:
        stall_seconds = float(
            os.environ.get("OPS_AGENT_RUN_STALL_SECONDS", "600") or 600
        )
        threading.Thread(
            target=_watchdog_loop,
            args=(repo, stall_seconds),
            name="ops-agent-run-watchdog",
            daemon=True,
        ).start()
        threading.Thread(
            target=_wiki_embed_loop,
            args=(settings,),
            name="ops-agent-wiki-embed",
            daemon=True,
        ).start()
    custom_tool_service = CustomToolService(repo, SecretBox())
    mcp_manager = McpManager(repo.list_mcp_servers(), SecretBox(), repo)
    mcp_manager.start()
    atexit.register(mcp_manager.close)
    for server_id, error in mcp_manager.errors.items():
        print(f"[worker] MCP Server {server_id} 启动失败：{error}", flush=True)
    context_store = ContextStore(
        repo,
        retention_days=settings.context_ref_retention_days,
        max_total_bytes=settings.context_ref_max_bytes,
    )
    try:
        rebuilt = repo.backfill_wiki_index()
        if rebuilt:
            print(f"[wiki] 启动回填完成：{rebuilt} 个页面", flush=True)
    except Exception:
        print("[wiki] 启动回填失败，将在首次检索时重试", flush=True)
    last_maintenance = 0.0
    upload_cleanup_lock = threading.Lock()
    last_scheduler_tick = 0.0
    last_notify_retry = 0.0
    last_approval_sweep = 0.0

    # checkpoint 与业务数据使用同一存储模式：SQLite 或 PostgreSQL
    try:
        with open_checkpointer(settings) as checkpointer:
            runtime = WorkerRuntime(
                repo=repo,
                settings=settings,
                settings_service=settings_service,
                notifier=notifier,
                custom_tool_service=custom_tool_service,
                mcp_manager=mcp_manager,
                context_store=context_store,
                checkpointer=checkpointer,
            )
            # 按正在执行的任务动态创建线程：没有运行就没有 Runner 线程，
            # 这个值只作为并行上限，避免一次涌入把模型和数据库打满。
            max_parallel = 1 if once else max(
                1, int(settings.worker_concurrency or 1)
            )
            active_runners: set[threading.Thread] = set()
            active_lock = threading.Lock()
            if max_parallel > 1:
                print(
                    f"[worker] 并行上限：{max_parallel}（按运行数动态起线程，"
                    "同一会话仍串行）",
                    flush=True,
                )
            while True:
                with active_lock:
                    for thread in [
                        item for item in active_runners if not item.is_alive()
                    ]:
                        active_runners.discard(thread)
                if time.monotonic() - last_scheduler_tick >= 15:
                    try:
                        created = scheduled_tick(repo)
                        if created:
                            print(
                                f"[scheduler] 已入队 {len(created)} 个定时任务运行",
                                flush=True,
                            )
                    except Exception:
                        print(
                            f"[scheduler] 检查定时任务失败，稍后重试：\n{traceback.format_exc()}",
                            flush=True,
                        )
                    last_scheduler_tick = time.monotonic()
                if time.monotonic() - last_approval_sweep >= 15:
                    try:
                        swept = expire_stale_approvals(repo)
                        if swept:
                            print(
                                f"[approval] 已结束 {swept} 个审批超时的运行",
                                flush=True,
                            )
                    except Exception:
                        print(
                            f"[approval] 清理过期审批失败，稍后重试：\n{traceback.format_exc()}",
                            flush=True,
                        )
                    last_approval_sweep = time.monotonic()
                if time.monotonic() - last_notify_retry >= 30:
                    try:
                        retried = notifier.retry_pending_deliveries()
                        if retried:
                            print(
                                f"[notify] 已重试 {retried} 条失败投递",
                                flush=True,
                            )
                    except Exception:
                        print(
                            f"[notify] 重试失败投递出错，稍后重试：\n{traceback.format_exc()}",
                            flush=True,
                        )
                    last_notify_retry = time.monotonic()
                if time.monotonic() - last_maintenance >= 3600:
                    try:
                        removed = context_store.cleanup_expired()
                        removed += context_store.enforce_capacity()
                        if removed:
                            print(
                                f"[worker] 清理过期上下文引用/工具原文 {removed} 条",
                                flush=True,
                            )
                    except Exception:
                        print(
                            f"[worker] 清理上下文引用失败，稍后重试：\n{traceback.format_exc()}",
                            flush=True,
                        )
                    try:
                        from ops_agent.ops.jobs import maybe_enqueue_backup_cleanup

                        enqueued = maybe_enqueue_backup_cleanup(repo, settings=settings)
                        if enqueued:
                            print(
                                f"[scheduler] 已入队 {len(enqueued)} 个备份清理任务",
                                flush=True,
                            )
                    except Exception:
                        print(
                            f"[scheduler] 检查备份清理失败，稍后重试：\n{traceback.format_exc()}",
                            flush=True,
                        )
                    try:
                        from ops_agent.ops.monitoring import maintain_metrics

                        stats = maintain_metrics(repo, settings)
                        pruned = stats["pruned"]
                        if (
                            stats["hourly_rollups"]
                            or stats["daily_rollups"]
                            or any(pruned.values())
                        ):
                            print(
                                "[monitor] 指标聚合："
                                f"小时 {stats['hourly_rollups']}，天 {stats['daily_rollups']}，"
                                f"清理 原始 {pruned['raw']} / 小时 {pruned['hourly']} / 天 {pruned['daily']}",
                                flush=True,
                            )
                    except Exception:
                        print(
                            f"[monitor] 指标聚合失败，稍后重试：\n{traceback.format_exc()}",
                            flush=True,
                        )
                    try:
                        from ops_agent.ops.retention import maintain_retention

                        stats = maintain_retention(repo, settings)
                        if (
                            stats["wiki_versions"]
                            or stats["evidence"]["expired"]
                            or stats["evidence"]["capacity"]
                            or stats["deliveries"]
                            or any(stats["events"].values())
                            or stats["run_events"]["events"]
                            or stats.get("agent_jobs")
                            or stats.get("attachments", {}).get("records")
                        ):
                            attachments = stats.get(
                                "attachments",
                                {"records": 0, "files": 0, "failed": 0},
                            )
                            print(
                                "[retention] 清理："
                                f"Wiki 版本 {stats['wiki_versions']}，"
                                f"证据 {stats['evidence']['expired']}+{stats['evidence']['capacity']}，"
                                f"事件 {stats['events']}，"
                                f"运行事件 {stats['run_events']}，"
                                f"Agent 任务 {stats.get('agent_jobs', 0)}，"
                                f"附件 {attachments.get('records', 0)}"
                                f"（文件 {attachments.get('files', 0)}，"
                                f"失败 {attachments.get('failed', 0)}），"
                                f"投递记录 {stats['deliveries']}",
                                flush=True,
                            )
                    except Exception:
                        print(
                            f"[retention] 保留清理失败，稍后重试：\n{traceback.format_exc()}",
                            flush=True,
                        )
                    # 清理要连远端主机，放到后台线程，避免拖慢运行调度。
                    if upload_cleanup_lock.acquire(blocking=False):

                        def _cleanup_uploads() -> None:
                            try:
                                from ops_agent.ops.upload_cleanup import (
                                    cleanup_stale_upload_jobs,
                                )

                                operational = (
                                    settings_service.resolve_operational_settings(
                                        settings
                                    )
                                )
                                upload_stats = cleanup_stale_upload_jobs(
                                    repo, operational
                                )
                                if upload_stats["removed"] or upload_stats["kept"]:
                                    print(
                                        "[upload] 清理过期上传任务："
                                        f"临时文件 {upload_stats['removed']}，"
                                        f"待重试 {upload_stats['kept']}",
                                        flush=True,
                                    )
                            except Exception:
                                print(
                                    "[upload] 上传任务清理失败，稍后重试：\n"
                                    f"{traceback.format_exc()}",
                                    flush=True,
                                )
                            finally:
                                upload_cleanup_lock.release()

                        threading.Thread(
                            target=_cleanup_uploads,
                            name="upload-cleanup",
                            daemon=True,
                        ).start()
                    last_maintenance = time.monotonic()
                with active_lock:
                    at_capacity = len(active_runners) >= max_parallel
                if at_capacity:
                    # 等任意一个 Runner 结束；最多等一个轮询间隔，期间照常做调度检查。
                    waiting = None
                    with active_lock:
                        waiting = next(iter(active_runners), None)
                    if waiting is not None:
                        waiting.join(timeout=poll_interval)
                    else:
                        time.sleep(poll_interval)
                    continue
                try:
                    run = repo.claim_next_run()
                except Exception:
                    print(
                        f"[worker] 认领运行失败，稍后重试：\n{traceback.format_exc()}",
                        flush=True,
                    )
                    if once:
                        return 1
                    time.sleep(poll_interval)
                    continue
                if run is None:
                    with active_lock:
                        has_active = bool(active_runners)
                    if has_active:
                        time.sleep(poll_interval)
                        continue
                    try:
                        processed = process_memory_jobs(
                            repo,
                            settings_service=settings_service,
                            base_settings=settings,
                        )
                        if processed:
                            continue
                    except Exception:
                        print(
                            "[worker] 项目记忆整理失败，稍后重试：\n"
                            f"{traceback.format_exc()}",
                            flush=True,
                        )
                    try:
                        from ops_agent.ops.jobs import process_next_ops_job

                        if process_next_ops_job(
                            repo,
                            settings=settings,
                            settings_service=settings_service,
                        ):
                            continue
                    except Exception:
                        print(
                            "[worker] 运维任务执行失败，稍后重试：\n"
                            f"{traceback.format_exc()}",
                            flush=True,
                        )
                    if once:
                        return 0
                    time.sleep(poll_interval)
                    continue
                print(f"[worker] 认领运行 {run.id}（会话 {run.session_id}）", flush=True)
                if once:
                    _execute_claimed_run(runtime, run)
                    return 0

                def run_in_thread(claimed=run) -> None:
                    try:
                        _execute_claimed_run(runtime, claimed)
                    finally:
                        with active_lock:
                            active_runners.discard(threading.current_thread())

                runner = threading.Thread(
                    target=run_in_thread,
                    name=f"ops-agent-run-{run.id[:8]}",
                    daemon=True,
                )
                with active_lock:
                    active_runners.add(runner)
                runner.start()
    finally:
        mcp_manager.close()


if __name__ == "__main__":
    sys.exit(run_worker())
