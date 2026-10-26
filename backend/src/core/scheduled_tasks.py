"""定时任务：cron 计算、到期入队与应用内调度（仅进程运行时生效）。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from croniter import croniter

MAX_LOOKAHEAD_DAYS = 370


def _now() -> datetime:
    return datetime.now(timezone.utc)


class CronError(ValueError):
    pass


def validate_cron(expression: str) -> str:
    value = " ".join(str(expression or "").split())
    if len(value.split()) != 5:
        raise CronError("Cron 表达式必须包含 5 个字段：分 时 日 月 周")
    if not croniter.is_valid(value):
        raise CronError("Cron 表达式不合法")
    try:
        next_run_at(value)
    except (ValueError, OverflowError) as exc:
        raise CronError("Cron 表达式无法计算下一次运行时间") from exc
    return value


def next_run_at(expression: str, base: datetime | None = None) -> datetime:
    """按服务器本地时区解释 cron，返回 UTC 时间。"""
    local_base = base.astimezone() if base is not None else datetime.now().astimezone()
    try:
        next_local = croniter(expression, local_base).get_next(datetime)
    except Exception as exc:  # croniter 的异常类型随版本变化，统一收敛
        raise CronError("Cron 表达式无法计算下一次运行时间") from exc
    if next_local - local_base > timedelta(days=MAX_LOOKAHEAD_DAYS):
        raise CronError("Cron 表达式触发间隔过长")
    return next_local.astimezone(timezone.utc)


def create_scheduled_run(repo: Any, task: Any) -> tuple[Any, Any]:
    now = datetime.now().astimezone()
    title = f"定时 · {task.name} · {now.strftime('%m-%d %H:%M')}"
    session = repo.create_session(
        title,
        permission_mode="auto",
        workspace_id=task.workspace_id,
        project_alias=task.project_alias,
    )
    run = repo.create_run(
        session.id,
        task.prompt,
        agent_version_id=task.agent_version_id,
        scheduled_task_id=task.id,
    )
    return session, run


def enqueue_task_now(repo: Any, task: Any) -> tuple[Any, Any]:
    session, run = create_scheduled_run(repo, task)
    repo.update_scheduled_task(
        task.id,
        last_run_id=run.id,
        last_run_at=_now(),
        last_status="queued",
        last_finished_at=None,
    )
    return session, run


def tick(repo: Any, now: datetime | None = None) -> list[str]:
    """把所有到期任务各入队一次；返回新建的 run id。"""
    current = now or _now()
    created: list[str] = []
    for task in repo.list_scheduled_tasks():
        if not task.enabled:
            continue
        if task.next_run_at is None:
            repo.update_scheduled_task(
                task.id, next_run_at=next_run_at(task.cron_expression, current)
            )
            continue
        if task.next_run_at > current:
            continue
        try:
            _, run = enqueue_task_now(repo, task)
            created.append(run.id)
            repo.update_scheduled_task(
                task.id,
                next_run_at=next_run_at(task.cron_expression, current),
                last_status="queued",
            )
        except Exception as exc:
            repo.update_scheduled_task(
                task.id,
                last_status="failed",
                last_run_at=current,
                last_finished_at=current,
                next_run_at=next_run_at(task.cron_expression, current),
                last_error=str(exc)[:500],
            )
    return created
