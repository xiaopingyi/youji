"""数据源性能观测：基于脱敏执行记录的确定性聚合。

只读取 ``query_executions``（语句已脱敏、结果不落库），计算成功率、
延迟分位数、慢查询与按时间桶的趋势。不调用模型，也不重新执行查询。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

MIN_HOURS = 1
MAX_HOURS = 720
SLOW_MS = 1000
TOP_STATEMENTS = 5
HOURLY_MAX_HOURS = 48


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _percentile(values: list[int], percentile: float) -> int | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    rank = (len(ordered) - 1) * percentile
    lower = int(rank)
    upper = min(lower + 1, len(ordered) - 1)
    weight = rank - lower
    return int(round(ordered[lower] * (1 - weight) + ordered[upper] * weight))


def _bucket_start(value: datetime, seconds: int) -> datetime:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    epoch = int(value.timestamp())
    return datetime.fromtimestamp(epoch - epoch % seconds, tz=timezone.utc)


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def _summarize(records: Iterable[Any]) -> dict[str, Any]:
    items = list(records)
    elapsed = [int(item.elapsed_ms or 0) for item in items]
    succeeded = [item for item in items if item.status == "succeeded"]
    failed = [item for item in items if item.status != "succeeded"]
    total = len(items)
    return {
        "total": total,
        "succeeded": len(succeeded),
        "failed": len(failed),
        "success_rate": round(len(succeeded) / total, 4) if total else None,
        "avg_elapsed_ms": int(round(sum(elapsed) / total)) if total else None,
        "p50_elapsed_ms": _percentile(elapsed, 0.5),
        "p95_elapsed_ms": _percentile(elapsed, 0.95),
        "max_elapsed_ms": max(elapsed) if elapsed else None,
        "slow_count": sum(1 for value in elapsed if value >= SLOW_MS),
        "truncated_count": sum(1 for item in items if item.truncated),
        "rows_returned": sum(int(item.row_count or 0) for item in items),
    }


def build_source_metrics(
    repo: Any,
    source_id: str,
    *,
    hours: int = 24,
    now: datetime | None = None,
) -> dict[str, Any]:
    source = repo.get_data_source(source_id)
    if source is None:
        raise ValueError("数据源不存在")
    bounded = max(MIN_HOURS, min(int(hours or 24), MAX_HOURS))
    current = now or _now()
    since = current - timedelta(hours=bounded)
    records = [
        item
        for item in repo.list_query_executions_since(source_id, since=since)
        if item.created_at is not None and item.created_at <= current
    ]
    bucket_seconds = 3600 if bounded <= HOURLY_MAX_HOURS else 86400
    buckets: dict[datetime, list[Any]] = {}
    for item in records:
        created = item.created_at
        if created is None:
            continue
        buckets.setdefault(_bucket_start(created, bucket_seconds), []).append(item)

    trend = []
    for start in sorted(buckets):
        summary = _summarize(buckets[start])
        trend.append(
            {
                "bucket_start": _iso(start),
                "total": summary["total"],
                "succeeded": summary["succeeded"],
                "failed": summary["failed"],
                "avg_elapsed_ms": summary["avg_elapsed_ms"],
                "p95_elapsed_ms": summary["p95_elapsed_ms"],
                "rows_returned": summary["rows_returned"],
            }
        )

    grouped: dict[str, list[Any]] = {}
    for item in records:
        grouped.setdefault(str(item.statement or ""), []).append(item)
    top = []
    for statement, items in sorted(
        grouped.items(), key=lambda pair: (-len(pair[1]), pair[0])
    )[:TOP_STATEMENTS]:
        summary = _summarize(items)
        top.append(
            {
                "statement": statement[:500],
                "count": summary["total"],
                "failed": summary["failed"],
                "avg_elapsed_ms": summary["avg_elapsed_ms"],
                "p95_elapsed_ms": summary["p95_elapsed_ms"],
            }
        )

    last_error = next(
        (item for item in reversed(records) if item.status != "succeeded"), None
    )
    last_success = next(
        (item for item in reversed(records) if item.status == "succeeded"), None
    )
    return {
        "data_source_id": source.id,
        "workspace_id": source.workspace_id,
        "kind": source.kind,
        "hours": bounded,
        "bucket_seconds": bucket_seconds,
        "window_start": _iso(since),
        "window_end": _iso(current),
        "summary": _summarize(records),
        "trend": trend,
        "top_statements": top,
        "last_success_at": _iso(last_success.created_at if last_success else None),
        "last_error_at": _iso(last_error.created_at if last_error else None),
        "last_error": (last_error.error if last_error else None),
        "slow_threshold_ms": SLOW_MS,
    }


def build_workspace_metrics(
    repo: Any,
    workspace_id: str,
    *,
    hours: int = 24,
    now: datetime | None = None,
) -> dict[str, Any]:
    if repo.get_workspace(workspace_id) is None:
        raise ValueError("项目不存在")
    bounded = max(MIN_HOURS, min(int(hours or 24), MAX_HOURS))
    current = now or _now()
    since = current - timedelta(hours=bounded)
    records = [
        item
        for item in repo.list_workspace_query_executions_since(
            workspace_id, since=since
        )
        if item.created_at is not None and item.created_at <= current
    ]
    by_source: dict[str, list[Any]] = {}
    for item in records:
        by_source.setdefault(item.data_source_id, []).append(item)
    sources = []
    for source in repo.list_data_sources(workspace_id=workspace_id):
        summary = _summarize(by_source.get(source.id, []))
        sources.append(
            {
                "data_source_id": source.id,
                "name": source.name,
                "kind": source.kind,
                "enabled": source.enabled,
                "last_status": source.last_status,
                **summary,
            }
        )
    return {
        "workspace_id": workspace_id,
        "hours": bounded,
        "window_start": _iso(since),
        "window_end": _iso(current),
        "summary": _summarize(records),
        "sources": sources,
        "slow_threshold_ms": SLOW_MS,
    }
