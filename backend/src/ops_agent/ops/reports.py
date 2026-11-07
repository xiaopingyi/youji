"""确定性报表与容量预测：只做聚合与线性回归，不使用模型。

报表数据来自指标样本、告警、隐患、备份与任务记录；所有结论都带
样本量、覆盖率、公式版本与时间窗，缺采不当作在线，人工关闭也不当作恢复。
"""

from __future__ import annotations

import csv
import io
import json
import math
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

from ops_agent.ops.monitoring import is_noise_disk_mount
from ops_agent.ops.scope import project_server_ids

REPORT_PERIODS = {"daily": 1, "weekly": 7, "monthly": 30}
REPORT_TITLES = {"daily": "运维日报", "weekly": "运维周报", "monthly": "运维月报"}
FORMULA_VERSION = "reports-v1"
CAPACITY_FORMULA_VERSION = "capacity-linear-v1"
DEFAULT_SAMPLE_INTERVAL_SECONDS = 60
ACTIVE_ALERT_STATES = ("firing", "unknown")
CLOSED_ALERT_STATES = ("resolved", "suppressed")
ACTIVE_FINDING_STATES = ("open", "acknowledged", "investigating")
CAPACITY_THRESHOLDS = {
    "disk.percent": 90.0,
    "inode.percent": 90.0,
    "memory.percent": 95.0,
    "swap.percent": 95.0,
    "services.failed_count": 1.0,
}
MIN_CAPACITY_SAMPLES = 10
MIN_CAPACITY_SPAN_HOURS = 24.0
MIN_CAPACITY_R2 = 0.5
MAX_FORECAST_DAYS = 3650.0
CSV_INJECTION_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


def _avg(values: Iterable[float]) -> float | None:
    items = [float(item) for item in values]
    if not items:
        return None
    return round(sum(items) / len(items), 4)


def _noise_disk_sample(item: Any) -> bool:
    dims = item.dimensions or {}
    return is_noise_disk_mount(
        str(dims.get("mount") or dims.get("mountpoint") or ""),
        str(dims.get("filesystem") or dims.get("device") or ""),
    )


def _max(values: Iterable[float]) -> float | None:
    items = [float(item) for item in values]
    return round(max(items), 4) if items else None


def _dimensions_key(dimensions: dict[str, Any] | None) -> str:
    return json.dumps(dimensions or {}, ensure_ascii=False, sort_keys=True)


def _csv_cell(value: Any) -> Any:
    """防止 CSV 公式注入；数字保持数字，其余转义。"""
    if value is None:
        return ""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value
    text = str(value)
    if text.startswith(CSV_INJECTION_PREFIXES):
        return "'" + text
    return text


def _linear_regression(
    points: list[tuple[datetime, float]],
) -> tuple[float, float, float]:
    """返回 (每天斜率, 截距, R²)。时间以天为单位。"""
    base = points[0][0]
    xs = [(item[0] - base).total_seconds() / 86_400 for item in points]
    ys = [item[1] for item in points]
    n = len(xs)
    mean_x = sum(xs) / n
    mean_y = sum(ys) / n
    denominator = sum((x - mean_x) ** 2 for x in xs)
    if denominator <= 0:
        return 0.0, mean_y, 0.0
    slope = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys)) / denominator
    intercept = mean_y - slope * mean_x
    ss_tot = sum((y - mean_y) ** 2 for y in ys)
    ss_res = sum((y - (intercept + slope * x)) ** 2 for x, y in zip(xs, ys))
    r2 = 0.0 if ss_tot <= 0 else max(0.0, min(1.0, 1 - ss_res / ss_tot))
    return slope, intercept, r2


def build_report(
    repo: Any,
    *,
    workspace_id: str,
    period: str = "daily",
    timezone_name: str = "UTC",
    sample_interval_seconds: int = DEFAULT_SAMPLE_INTERVAL_SECONDS,
    now: datetime | None = None,
) -> dict[str, Any]:
    if period not in REPORT_PERIODS:
        raise ValueError(f"不支持的报表周期：{period}")
    generated_at = now or datetime.now(timezone.utc)
    days = REPORT_PERIODS[period]
    start = generated_at - timedelta(days=days)
    interval = max(10, int(sample_interval_seconds or DEFAULT_SAMPLE_INTERVAL_SECONDS))
    expected_samples = max(1, int((generated_at - start).total_seconds() / interval))

    servers = project_server_ids(repo, workspace_id)
    samples = [
        item
        for item in repo.list_metric_samples_between(start=start, end=generated_at)
        if item.workspace_id == workspace_id
    ]

    by_server: dict[str, list[Any]] = defaultdict(list)
    for sample in samples:
        by_server[sample.server_id].append(sample)

    server_rows: list[dict[str, Any]] = []
    for server_id in servers:
        rows = by_server.get(server_id, [])
        metrics: dict[str, list[float]] = defaultdict(list)
        for item in rows:
            if item.metric == "disk.percent" and _noise_disk_sample(item):
                continue
            metrics[item.metric].append(float(item.value))
        disk_latest: dict[str, tuple[datetime, float]] = {}
        for item in rows:
            if item.metric != "disk.percent" or _noise_disk_sample(item):
                continue
            dims = item.dimensions or {}
            mount = str(dims.get("mount") or dims.get("mountpoint") or "?")
            observed = _aware(item.observed_at) or generated_at
            current = disk_latest.get(mount)
            if current is None or observed > current[0]:
                disk_latest[mount] = (observed, float(item.value))
        disk_details = [
            {"mount": mount, "value": round(value, 2)}
            for mount, (_observed, value) in sorted(disk_latest.items())
        ]
        last_sample_at = max(
            (_aware(item.observed_at) for item in rows),
            default=None,
        )
        coverage = min(1.0, len(rows) / expected_samples) if rows else 0.0
        server_rows.append(
            {
                "server_id": server_id,
                "sample_count": len(rows),
                "expected_samples": expected_samples,
                "coverage_ratio": round(coverage, 4),
                "availability": (
                    "unknown" if not rows else "estimated"
                ),
                "last_sample_at": _iso(last_sample_at),
                "cpu_avg": _avg(metrics.get("cpu.percent", [])),
                "memory_avg": _avg(metrics.get("memory.percent", [])),
                "load_avg": _avg(metrics.get("load.1", [])),
                "disk_max": _max(metrics.get("disk.percent", [])),
                "disk_mounts": sorted(disk_details, key=lambda item: item["mount"]),
                "failed_services_max": _max(
                    metrics.get("services.failed_count", [])
                ),
            }
        )

    covered = [item for item in server_rows if item["sample_count"] > 0]
    coverage_summary = {
        "servers": len(servers),
        "servers_with_samples": len(covered),
        "servers_missing": [
            item["server_id"] for item in server_rows if item["sample_count"] == 0
        ],
        "sample_count": len(samples),
        "expected_samples_per_server": expected_samples,
        "coverage_ratio": (
            round(
                sum(item["coverage_ratio"] for item in covered) / len(covered),
                4,
            )
            if covered
            else 0.0
        ),
        "sample_interval_seconds": interval,
    }

    alerts = repo.list_alert_instances(workspace_id=workspace_id, limit=2000)
    alert_opened = 0
    alert_recovered = 0
    mttr_values: list[float] = []
    alert_by_severity: dict[str, int] = defaultdict(int)
    alert_active_now = 0
    for alert in alerts:
        first = _aware(alert.first_fired_at)
        recovered = _aware(alert.recovered_at)
        if first is not None and first >= start:
            alert_opened += 1
            alert_by_severity[str(alert.severity or "unknown")] += 1
        if recovered is not None and recovered >= start:
            alert_recovered += 1
            if first is not None and recovered > first:
                mttr_values.append((recovered - first).total_seconds())
        if (
            alert.condition_state in ACTIVE_ALERT_STATES
            and alert.workflow_state not in CLOSED_ALERT_STATES
        ):
            alert_active_now += 1

    alerts_summary = {
        "opened": alert_opened,
        "recovered": alert_recovered,
        "active_now": alert_active_now,
        "mttr_seconds": _avg(mttr_values),
        "mttr_samples": len(mttr_values),
        "by_severity": dict(sorted(alert_by_severity.items())),
    }

    findings = repo.list_findings(workspace_id=workspace_id, limit=2000)
    finding_opened = 0
    finding_resolved = 0
    finding_active_now = 0
    finding_by_severity: dict[str, int] = defaultdict(int)
    finding_by_category: dict[str, int] = defaultdict(int)
    for finding in findings:
        first = _aware(finding.first_seen_at)
        resolved = _aware(finding.resolved_at)
        if first is not None and first >= start:
            finding_opened += 1
            finding_by_severity[str(finding.severity or "unknown")] += 1
            finding_by_category[str(finding.category or "unknown")] += 1
        if resolved is not None and resolved >= start:
            finding_resolved += 1
        if finding.status in ACTIVE_FINDING_STATES:
            finding_active_now += 1
    findings_summary = {
        "opened": finding_opened,
        "resolved": finding_resolved,
        "active_now": finding_active_now,
        "by_severity": dict(sorted(finding_by_severity.items())),
        "by_category": dict(sorted(finding_by_category.items())),
    }

    backup_rows: list[Any] = []
    for source_workspace, _server_id, source_path in repo.list_file_backup_sources(
        workspace_id=workspace_id
    ):
        for item in repo.list_file_backups(
            workspace_id=source_workspace,
            server_id=_server_id,
            source_path=source_path,
        ):
            created = _aware(item.created_at)
            if created is not None and start <= created < generated_at:
                backup_rows.append(item)
    backups_summary = {
        "created": len(backup_rows),
        "verified": sum(1 for item in backup_rows if item.status == "verified"),
        "failed": sum(1 for item in backup_rows if item.status != "verified"),
        "pinned": sum(1 for item in backup_rows if item.pinned),
        "total_bytes": sum(int(item.size_bytes or 0) for item in backup_rows),
    }

    jobs = [
        item
        for item in repo.list_ops_jobs(workspace_id, limit=1000)
        if (_aware(item.created_at) or start) >= start
    ]
    jobs_summary = {
        "total": len(jobs),
        "succeeded": sum(1 for item in jobs if item.status == "succeeded"),
        "partial": sum(1 for item in jobs if item.status == "partial"),
        "failed": sum(1 for item in jobs if item.status == "failed"),
        "running": sum(1 for item in jobs if item.status in {"queued", "running"}),
        "by_type": dict(
            sorted(
                {
                    job_type: sum(1 for item in jobs if item.job_type == job_type)
                    for job_type in {item.job_type for item in jobs}
                }.items()
            )
        ),
    }

    return {
        "workspace_id": workspace_id,
        "period": period,
        "title": REPORT_TITLES[period],
        "start": _iso(start),
        "end": _iso(generated_at),
        "timezone": timezone_name,
        "generated_at": _iso(generated_at),
        "formula_version": FORMULA_VERSION,
        "coverage": coverage_summary,
        "servers": server_rows,
        "alerts": alerts_summary,
        "findings": findings_summary,
        "backups": backups_summary,
        "jobs": jobs_summary,
        "notes": [
            "可用率是按样本覆盖率给出的估计，缺采不视为在线。",
            "MTTR 只统计有明确恢复时间的告警；人工关闭不算恢复。",
            "所有聚合为确定性计算，不使用模型生成正文。",
        ],
    }


def render_markdown(report: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(f"# {report.get('title') or '运维报表'}")
    lines.append("")
    lines.append(f"- 项目：`{report['workspace_id']}`")
    lines.append(f"- 周期：{report['period']}（{report['start']} ~ {report['end']}）")
    lines.append(f"- 时区：{report['timezone']}")
    lines.append(f"- 公式版本：{report['formula_version']}")
    lines.append(f"- 生成时间：{report['generated_at']}")
    lines.append("")

    coverage = report["coverage"]
    lines.append("## 覆盖与可用率")
    lines.append("")
    lines.append(
        f"服务器 {coverage['servers_with_samples']}/{coverage['servers']} 有样本，"
        f"平均覆盖率 {coverage['coverage_ratio'] * 100:.1f}%，"
        f"样本间隔 {coverage['sample_interval_seconds']}s。"
    )
    if coverage["servers_missing"]:
        lines.append("")
        lines.append(
            "缺采服务器：" + "、".join(f"`{item}`" for item in coverage["servers_missing"])
        )
    lines.append("")
    lines.append("| 服务器 | 样本 | 期望 | 覆盖率 | 最后采样 | 可用性 |")
    lines.append("|---|---:|---:|---:|---|---|")
    for item in report["servers"]:
        lines.append(
            f"| {item['server_id']} | {item['sample_count']} | {item['expected_samples']} | "
            f"{item['coverage_ratio'] * 100:.1f}% | {item['last_sample_at'] or '—'} | "
            f"{item['availability']} |"
        )
    lines.append("")

    lines.append("## 资源摘要")
    lines.append("")
    lines.append("| 服务器 | CPU 平均 | 内存平均 | 磁盘最高 | 负载 1m | 失败服务 |")
    lines.append("|---|---:|---:|---:|---:|---:|")
    for item in report["servers"]:
        lines.append(
            f"| {item['server_id']} | {_fmt(item['cpu_avg'])} | {_fmt(item['memory_avg'])} | "
            f"{_fmt(item['disk_max'])} | {_fmt(item['load_avg'])} | "
            f"{_fmt(item['failed_services_max'])} |"
        )
    lines.append("")

    alerts = report["alerts"]
    lines.append("## 告警")
    lines.append("")
    lines.append(
        f"新增 {alerts['opened']}，恢复 {alerts['recovered']}，当前活动 {alerts['active_now']}；"
        f"MTTR {_duration(alerts['mttr_seconds'])}（{alerts['mttr_samples']} 个有效恢复样本）。"
    )
    if alerts["by_severity"]:
        lines.append("")
        lines.append("级别分布：" + "，".join(
            f"{key} {value}" for key, value in alerts["by_severity"].items()
        ))
    lines.append("")

    findings = report["findings"]
    lines.append("## 隐患")
    lines.append("")
    lines.append(
        f"新增 {findings['opened']}，解决 {findings['resolved']}，当前活动 {findings['active_now']}。"
    )
    if findings["by_category"]:
        lines.append("")
        lines.append("分类分布：" + "，".join(
            f"{key} {value}" for key, value in findings["by_category"].items()
        ))
    lines.append("")

    backups = report["backups"]
    lines.append("## 备份")
    lines.append("")
    lines.append(
        f"新增 {backups['created']} 个版本，校验通过 {backups['verified']}，"
        f"失败 {backups['failed']}，pin {backups['pinned']}，"
        f"共 {backups['total_bytes']} 字节。"
    )
    lines.append("")

    jobs = report["jobs"]
    lines.append("## 任务")
    lines.append("")
    lines.append(
        f"共 {jobs['total']} 个任务：成功 {jobs['succeeded']}，部分成功 {jobs['partial']}，"
        f"失败 {jobs['failed']}，排队/运行 {jobs['running']}。"
    )
    lines.append("")
    lines.append("## 说明")
    lines.append("")
    for note in report["notes"]:
        lines.append(f"- {note}")
    lines.append("")
    return "\n".join(lines)


def render_csv(report: dict[str, Any]) -> str:
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(
        [
            "server_id",
            "sample_count",
            "expected_samples",
            "coverage_ratio",
            "availability",
            "last_sample_at",
            "cpu_avg",
            "memory_avg",
            "load_avg",
            "disk_max",
            "failed_services_max",
        ]
    )
    for item in report["servers"]:
        writer.writerow(
            [
                _csv_cell(item["server_id"]),
                _csv_cell(item["sample_count"]),
                _csv_cell(item["expected_samples"]),
                _csv_cell(item["coverage_ratio"]),
                _csv_cell(item["availability"]),
                _csv_cell(item["last_sample_at"]),
                _csv_cell(item["cpu_avg"]),
                _csv_cell(item["memory_avg"]),
                _csv_cell(item["load_avg"]),
                _csv_cell(item["disk_max"]),
                _csv_cell(item["failed_services_max"]),
            ]
        )
    return buffer.getvalue()


def build_capacity(
    repo: Any,
    *,
    workspace_id: str,
    metric: str = "disk.percent",
    days: int = 30,
    threshold: float | None = None,
    sample_interval_seconds: int = DEFAULT_SAMPLE_INTERVAL_SECONDS,
    min_samples: int = MIN_CAPACITY_SAMPLES,
    min_span_hours: float = MIN_CAPACITY_SPAN_HOURS,
    now: datetime | None = None,
) -> dict[str, Any]:
    generated_at = now or datetime.now(timezone.utc)
    window_days = max(1, min(int(days), 365))
    start = generated_at - timedelta(days=window_days)
    limit = threshold if threshold is not None else CAPACITY_THRESHOLDS.get(metric, 90.0)
    servers = project_server_ids(repo, workspace_id)
    samples = [
        item
        for item in repo.list_metric_samples_between(start=start, end=generated_at)
        if item.workspace_id == workspace_id and item.metric == metric
        and not (metric == "disk.percent" and _noise_disk_sample(item))
    ]
    grouped: dict[tuple[str, str], list[Any]] = defaultdict(list)
    for item in samples:
        grouped[(item.server_id, _dimensions_key(item.dimensions))].append(item)

    interval = max(10, int(sample_interval_seconds or DEFAULT_SAMPLE_INTERVAL_SECONDS))
    expected_samples = max(1, int((generated_at - start).total_seconds() / interval))
    series: list[dict[str, Any]] = []
    for (server_id, dimensions_key), rows in sorted(grouped.items()):
        rows.sort(key=lambda item: _aware(item.observed_at) or generated_at)
        points = [
            (_aware(item.observed_at) or generated_at, float(item.value))
            for item in rows
        ]
        first, last = points[0][0], points[-1][0]
        span_hours = (last - first).total_seconds() / 3600
        last_value = round(points[-1][1], 4)
        dimensions = rows[-1].dimensions or {}
        base = {
            "server_id": server_id,
            "metric": metric,
            "dimensions": dimensions,
            "dimensions_key": dimensions_key,
            "threshold": limit,
            "last_value": last_value,
            "sample_count": len(points),
            "expected_samples": expected_samples,
            "coverage_ratio": round(min(1.0, len(points) / expected_samples), 4),
            "window_start": _iso(start),
            "window_end": _iso(generated_at),
            "first_sample_at": _iso(first),
            "last_sample_at": _iso(last),
            "span_hours": round(span_hours, 2),
            "method": "least_squares_linear",
            "formula_version": CAPACITY_FORMULA_VERSION,
        }
        if len(points) < min_samples or span_hours < min_span_hours:
            base.update(
                {
                    "status": "insufficient_data",
                    "reason": (
                        f"需要至少 {min_samples} 个样本且跨度 ≥ {min_span_hours:g} 小时；"
                        f"当前 {len(points)} 个样本 / {span_hours:.1f} 小时"
                    ),
                    "slope_per_day": None,
                    "r2": None,
                    "days_to_threshold": None,
                    "predicted_at": None,
                }
            )
            series.append(base)
            continue
        slope, _intercept, r2 = _linear_regression(points)
        base["slope_per_day"] = round(slope, 6)
        base["r2"] = round(r2, 4)
        if last_value >= limit:
            base.update(
                {
                    "status": "exceeded",
                    "reason": f"当前值 {last_value:g} 已达到阈值 {limit:g}",
                    "days_to_threshold": 0.0,
                    "predicted_at": _iso(generated_at),
                }
            )
        elif slope <= 0:
            base.update(
                {
                    "status": "stable",
                    "reason": "趋势持平或下降，不输出耗尽预测",
                    "days_to_threshold": None,
                    "predicted_at": None,
                }
            )
        else:
            days_to_threshold = (limit - last_value) / slope
            if days_to_threshold > MAX_FORECAST_DAYS:
                base.update(
                    {
                        "status": "no_forecast",
                        "reason": f"预计超过 {MAX_FORECAST_DAYS:g} 天，不输出耗尽日",
                        "days_to_threshold": round(days_to_threshold, 2),
                        "predicted_at": None,
                    }
                )
            elif r2 < MIN_CAPACITY_R2:
                base.update(
                    {
                        "status": "low_confidence",
                        "reason": f"拟合 R²={r2:.2f} 低于 {MIN_CAPACITY_R2:g}，仅作参考",
                        "days_to_threshold": round(days_to_threshold, 2),
                        "predicted_at": _iso(
                            generated_at + timedelta(days=days_to_threshold)
                        ),
                    }
                )
            else:
                base.update(
                    {
                        "status": "forecast",
                        "reason": f"按线性趋势预计 {days_to_threshold:.1f} 天达到阈值",
                        "days_to_threshold": round(days_to_threshold, 2),
                        "predicted_at": _iso(
                            generated_at + timedelta(days=days_to_threshold)
                        ),
                    }
                )
        series.append(base)

    counts: dict[str, int] = defaultdict(int)
    for item in series:
        counts[item["status"]] += 1
    return {
        "workspace_id": workspace_id,
        "metric": metric,
        "days": window_days,
        "threshold": limit,
        "start": _iso(start),
        "end": _iso(generated_at),
        "formula_version": CAPACITY_FORMULA_VERSION,
        "sample_interval_seconds": interval,
        "servers": servers,
        "series": series,
        "summary": {
            "series": len(series),
            "by_status": dict(sorted(counts.items())),
            "min_samples": min_samples,
            "min_span_hours": min_span_hours,
            "min_r2": MIN_CAPACITY_R2,
        },
        "notes": [
            "预测使用最小二乘线性回归，时间单位为天；R² 低于阈值时只作参考。",
            "样本不足或波动过大时不输出确定耗尽日。",
            "阈值默认：磁盘/inode 90%，内存/Swap 95%，失败服务 1。",
        ],
    }


def _fmt(value: Any) -> str:
    if value is None:
        return "—"
    try:
        return f"{float(value):.2f}"
    except (TypeError, ValueError):
        return str(value)


def _duration(seconds: Any) -> str:
    if seconds is None:
        return "—"
    total = int(float(seconds))
    if total < 60:
        return f"{total}s"
    if total < 3600:
        return f"{total // 60}m{total % 60}s"
    return f"{total // 3600}h{(total % 3600) // 60}m"


def capacity_render_markdown(payload: dict[str, Any]) -> str:
    lines = [
        f"# 容量预测：{payload['metric']}",
        "",
        f"- 项目：`{payload['workspace_id']}`",
        f"- 窗口：{payload['start']} ~ {payload['end']}（{payload['days']} 天）",
        f"- 阈值：{payload['threshold']:g}",
        f"- 公式版本：{payload['formula_version']}",
        "",
        "| 服务器 | 维度 | 当前值 | 斜率/天 | R² | 预计天数 | 状态 | 说明 |",
        "|---|---|---:|---:|---:|---:|---|---|",
    ]
    for item in payload["series"]:
        dimensions = item.get("dimensions") or {}
        dimension_text = (
            str(dimensions.get("mount") or dimensions.get("mountpoint") or "")
            if dimensions
            else ""
        )
        lines.append(
            f"| {item['server_id']} | {dimension_text or '—'} | {item['last_value']:g} | "
            f"{_fmt(item['slope_per_day'])} | {_fmt(item['r2'])} | "
            f"{_fmt(item['days_to_threshold'])} | {item['status']} | {item['reason']} |"
        )
    lines.append("")
    for note in payload["notes"]:
        lines.append(f"- {note}")
    lines.append("")
    return "\n".join(lines)
