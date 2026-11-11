"""用量统计、失败运行与超时审批。"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import case, func, select

from core.db import ApprovalRecord, RunRecord, SessionRecord, UsageRecord
from core.redaction import redact_text
from ops_agent.repositories.base import _now

_ACTIVE_RUN_STATUSES = {
    "queued",
    "running",
    "waiting_approval",
    "waiting_client_tool",
}


def _percentile(values: list[float], ratio: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, round((len(ordered) - 1) * ratio)))
    return round(ordered[index], 1)


class UsageRepositoryMixin:
    # ---------- usage ----------

    def record_usage(
        self,
        *,
        run_id: str | None,
        session_id: str | None,
        model: str,
        prompt_tokens: int,
        completion_tokens: int,
        total_tokens: int,
        usage_source: str,
        latency_ms: int,
        cost_usd: float = 0.0,
    ) -> None:
        with self._sf() as session:
            session.add(
                UsageRecord(
                    run_id=run_id,
                    session_id=session_id,
                    model=model,
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    total_tokens=total_tokens,
                    usage_source=usage_source,
                    latency_ms=latency_ms,
                    cost_usd=max(0.0, float(cost_usd or 0.0)),
                )
            )
            session.commit()

    def run_usage_totals(self, run_ids: list[str]) -> dict[str, dict[str, int]]:
        if not run_ids:
            return {}
        with self._sf() as session:
            rows = session.execute(
                select(
                    UsageRecord.run_id,
                    func.coalesce(func.sum(UsageRecord.prompt_tokens), 0),
                    func.coalesce(func.sum(UsageRecord.completion_tokens), 0),
                    func.coalesce(func.sum(UsageRecord.total_tokens), 0),
                    func.count(UsageRecord.id),
                )
                .where(UsageRecord.run_id.in_(run_ids))
                .group_by(UsageRecord.run_id)
            )
            return {
                str(run_id): {
                    "prompt_tokens": int(prompt_tokens),
                    "completion_tokens": int(completion_tokens),
                    "total_tokens": int(total_tokens),
                    "calls": int(calls),
                }
                for run_id, prompt_tokens, completion_tokens, total_tokens, calls in rows
            }

    def usage_summary(
        self, *, days: int = 7, tz_offset_minutes: int = 0
    ) -> dict[str, Any]:
        since = _now() - timedelta(days=days)
        # 按客户端本地日期分桶：SQLite date() 默认按 UTC，直接分组会让本地「今天」错位
        day_modifier = f"{int(tz_offset_minutes)} minutes"
        with self._sf() as session:
            totals = session.execute(
                select(
                    func.count(UsageRecord.id),
                    func.coalesce(func.sum(UsageRecord.prompt_tokens), 0),
                    func.coalesce(func.sum(UsageRecord.completion_tokens), 0),
                    func.coalesce(func.sum(UsageRecord.total_tokens), 0),
                    func.coalesce(func.avg(UsageRecord.latency_ms), 0),
                    func.coalesce(func.sum(UsageRecord.cost_usd), 0),
                ).where(UsageRecord.created_at >= since)
            ).one()
            estimated = (
                session.scalar(
                    select(func.count(UsageRecord.id)).where(
                        UsageRecord.created_at >= since,
                        UsageRecord.usage_source == "estimated",
                    )
                )
                or 0
            )
            by_model_rows = session.execute(
                select(
                    UsageRecord.model,
                    func.count(UsageRecord.id),
                    func.coalesce(func.sum(UsageRecord.total_tokens), 0),
                    func.coalesce(func.avg(UsageRecord.latency_ms), 0),
                    func.coalesce(func.sum(UsageRecord.cost_usd), 0),
                )
                .where(UsageRecord.created_at >= since)
                .group_by(UsageRecord.model)
                .order_by(func.count(UsageRecord.id).desc())
            ).all()
            day_col = func.date(UsageRecord.created_at, day_modifier)
            estimated_case = func.sum(
                case((UsageRecord.usage_source == "estimated", 1), else_=0)
            )
            by_day_rows = session.execute(
                select(
                    day_col,
                    func.count(UsageRecord.id),
                    func.coalesce(func.sum(UsageRecord.total_tokens), 0),
                    estimated_case,
                    func.coalesce(func.sum(UsageRecord.cost_usd), 0),
                )
                .where(UsageRecord.created_at >= since)
                .group_by(day_col)
                .order_by(day_col)
            ).all()
            latencies = [
                float(value)
                for value in session.scalars(
                    select(UsageRecord.latency_ms).where(
                        UsageRecord.created_at >= since,
                        UsageRecord.latency_ms.is_not(None),
                    )
                )
                if value is not None
            ]
            run_rows = session.execute(
                select(RunRecord.status, func.count(RunRecord.id))
                .where(RunRecord.created_at >= since)
                .group_by(RunRecord.status)
            ).all()
            run_day_rows = session.execute(
                select(
                    func.date(RunRecord.created_at, day_modifier),
                    func.count(RunRecord.id),
                    func.coalesce(
                        func.sum(case((RunRecord.status == "failed", 1), else_=0)),
                        0,
                    ),
                )
                .where(RunRecord.created_at >= since)
                .group_by(func.date(RunRecord.created_at, day_modifier))
            ).all()
            error_rows = session.execute(
                select(RunRecord.error, func.count(RunRecord.id))
                .where(
                    RunRecord.created_at >= since,
                    RunRecord.status == "failed",
                    RunRecord.error.is_not(None),
                )
                .group_by(RunRecord.error)
                .order_by(func.count(RunRecord.id).desc())
                .limit(5)
            ).all()
            session_rows = session.execute(
                select(
                    UsageRecord.session_id,
                    SessionRecord.title,
                    func.count(UsageRecord.id),
                    func.coalesce(func.sum(UsageRecord.total_tokens), 0),
                    func.coalesce(func.sum(UsageRecord.cost_usd), 0),
                    func.max(UsageRecord.created_at),
                )
                .join(SessionRecord, SessionRecord.id == UsageRecord.session_id)
                .where(
                    UsageRecord.created_at >= since,
                    UsageRecord.session_id.is_not(None),
                )
                .group_by(UsageRecord.session_id, SessionRecord.title)
                .order_by(
                    func.coalesce(func.sum(UsageRecord.cost_usd), 0).desc(),
                    func.coalesce(func.sum(UsageRecord.total_tokens), 0).desc(),
                )
                .limit(6)
            ).all()
        calls = int(totals[0] or 0)
        run_counts = {str(status): int(count or 0) for status, count in run_rows}
        run_stats = {
            "total": sum(run_counts.values()),
            "succeeded": run_counts.get("succeeded", 0),
            "failed": run_counts.get("failed", 0),
            "cancelled": run_counts.get("cancelled", 0),
            "active": sum(
                count
                for status, count in run_counts.items()
                if status in _ACTIVE_RUN_STATUSES
            ),
        }
        run_day_map = {
            str(row[0]): {
                "runs": int(row[1] or 0),
                "failed_runs": int(row[2] or 0),
            }
            for row in run_day_rows
        }
        by_day = []
        for row in by_day_rows:
            date = str(row[0])
            day_runs = run_day_map.get(date, {})
            by_day.append(
                {
                    "date": date,
                    "calls": int(row[1]),
                    "total_tokens": int(row[2]),
                    "estimated_calls": int(row[3] or 0),
                    "cost_usd": round(float(row[4] or 0), 6),
                    "runs": day_runs.get("runs", 0),
                    "failed_runs": day_runs.get("failed_runs", 0),
                }
            )
        # 有运行但没有模型调用的日期也要出现在趋势里（例如运行在模型调用前失败）
        usage_dates = {item["date"] for item in by_day}
        for date, day_runs in run_day_map.items():
            if date in usage_dates:
                continue
            by_day.append(
                {
                    "date": date,
                    "calls": 0,
                    "total_tokens": 0,
                    "estimated_calls": 0,
                    "cost_usd": 0.0,
                    "runs": day_runs["runs"],
                    "failed_runs": day_runs["failed_runs"],
                }
            )
        by_day.sort(key=lambda item: item["date"])
        return {
            "days": days,
            "totals": {
                "calls": calls,
                "prompt_tokens": int(totals[1] or 0),
                "completion_tokens": int(totals[2] or 0),
                "total_tokens": int(totals[3] or 0),
                "avg_latency_ms": round(float(totals[4] or 0), 1),
                "p50_latency_ms": _percentile(latencies, 0.5),
                "p95_latency_ms": _percentile(latencies, 0.95),
                "cost_usd": round(float(totals[5] or 0), 6),
                "estimated_calls": int(estimated),
                "provider_calls": calls - int(estimated),
            },
            "run_stats": run_stats,
            "top_errors": [
                {
                    "error": (redact_text(str(error)) or "")[:200],
                    "count": int(count or 0),
                }
                for error, count in error_rows
            ],
            "by_model": [
                {
                    "model": row[0],
                    "calls": int(row[1]),
                    "total_tokens": int(row[2]),
                    "avg_latency_ms": round(float(row[3] or 0), 1),
                    "cost_usd": round(float(row[4] or 0), 6),
                }
                for row in by_model_rows
            ],
            "by_session": [
                {
                    "session_id": str(row[0]),
                    "title": row[1] or "未命名会话",
                    "calls": int(row[2]),
                    "total_tokens": int(row[3]),
                    "cost_usd": round(float(row[4] or 0), 6),
                    "last_used_at": row[5].isoformat() if row[5] else None,
                }
                for row in session_rows
            ],
            "by_day": by_day,
        }

    def failed_runs(self, *, days: int = 7, limit: int = 10) -> list[RunRecord]:
        since = _now() - timedelta(days=days)
        with self._sf() as session:
            return list(
                session.scalars(
                    select(RunRecord)
                    .where(RunRecord.status == "failed", RunRecord.finished_at >= since)
                    .order_by(RunRecord.finished_at.desc())
                    .limit(limit)
                )
            )

    def stale_pending_approvals(self, *, minutes: int = 30) -> list[ApprovalRecord]:
        threshold = _now() - timedelta(minutes=minutes)
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ApprovalRecord)
                    .where(
                        ApprovalRecord.status == "pending",
                        ApprovalRecord.created_at < threshold,
                    )
                    .order_by(ApprovalRecord.created_at)
                )
            )

