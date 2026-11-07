"""轻量监控：SSH 指标采样、阈值告警与通知。"""

from __future__ import annotations

import fnmatch
import hashlib
import json
import threading
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy.exc import IntegrityError

from ops_agent.config import Settings
from ops_agent.ops.scope import resolve_server_scope
from ops_agent.ops.wiki import refresh_project_wiki, refresh_server_wiki
from ops_agent.servers import find_target, run_remote

CPU_METRIC = "cpu.percent"
MEMORY_METRIC = "memory.percent"
LOAD_METRIC = "load.1"
DISK_METRIC = "disk.percent"
FAILED_SERVICES_METRIC = "services.failed_count"
SAMPLE_FAILED_METRIC = "sample.failed"

MONITOR_COMMAND = (
    "printf '__OPS_CPU__\\n'; vmstat 1 2 2>/dev/null | tail -n 1; "
    "printf '__OPS_MEM__\\n'; head -n 5 /proc/meminfo 2>/dev/null; "
    "printf '__OPS_LOAD__\\n'; cat /proc/loadavg 2>/dev/null; "
    "printf '__OPS_DF__\\n'; df -PkTk 2>/dev/null | tail -n +2; "
    "printf '__OPS_FAILED__\\n'; "
    "if command -v systemctl >/dev/null 2>&1; then "
    "systemctl --failed --no-pager --no-legend 2>/dev/null | wc -l; "
    "else echo -1; fi"
)

DEFAULT_RULES = (
    {
        "name": "CPU 使用率过高",
        "metric": CPU_METRIC,
        "comparator": ">",
        "threshold": 90.0,
        "recovery_threshold": 85.0,
        "consecutive": 3,
        "severity": "warning",
    },
    {
        "name": "内存使用率过高",
        "metric": MEMORY_METRIC,
        "comparator": ">",
        "threshold": 85.0,
        "recovery_threshold": 80.0,
        "consecutive": 3,
        "severity": "warning",
    },
    {
        "name": "磁盘使用率过高",
        "metric": DISK_METRIC,
        "comparator": ">",
        "threshold": 85.0,
        "recovery_threshold": 80.0,
        "consecutive": 2,
        "severity": "warning",
    },
    {
        "name": "主机连续采样失败",
        "metric": SAMPLE_FAILED_METRIC,
        "comparator": ">",
        "threshold": 0.5,
        "recovery_threshold": 0.5,
        "consecutive": 3,
        "severity": "critical",
    },
)

_DISK_SKIP_TYPES = {
    "tmpfs",
    "devtmpfs",
    "squashfs",
    "overlay",
    "aufs",
    "nsfs",
    "shm",
    "efivarfs",
}
_DISK_SKIP_MOUNT_PREFIXES = (
    "/var/lib/docker/",
    "/var/lib/containerd/",
    "/var/lib/containers/",
    "/var/lib/kubelet/",
    "/run/docker/",
    "/run/containerd/",
    "/snap/",
    "/sys/",
)
_DEFAULT_ALERT_RULES_LOCK = threading.Lock()


def is_noise_disk_mount(mount: str, filesystem: str = "") -> bool:
    """容器/快照类伪挂载：df 里同一块盘会重复几十行，展示与告警都只保留真实文件系统。"""
    if (filesystem or "").strip().lower() in _DISK_SKIP_TYPES:
        return True
    path = (mount or "").strip()
    return any(path.startswith(prefix) for prefix in _DISK_SKIP_MOUNT_PREFIXES)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def ensure_default_alert_rules(repo: Any, *, only_missing: bool = False) -> None:
    with _DEFAULT_ALERT_RULES_LOCK:
        existing = repo.list_alert_rules(enabled_only=False)
        if existing and not only_missing:
            return
        names = {rule.name for rule in existing}
        for rule in DEFAULT_RULES:
            if only_missing and rule["name"] in names:
                continue
            try:
                repo.create_alert_rule(builtin=True, enabled=True, workspace_id=None, **rule)
            except IntegrityError:
                continue


def _sections(raw: str) -> dict[str, str]:
    result: dict[str, str] = {}
    current: str | None = None
    buffer: list[str] = []
    for line in raw.splitlines():
        if line.startswith("__OPS_") and line.endswith("__"):
            if current is not None:
                result[current] = "\n".join(buffer).strip()
            current = line
            buffer = []
        elif current is not None:
            buffer.append(line)
    if current is not None:
        result[current] = "\n".join(buffer).strip()
    return result


def _clamp(value: float) -> float:
    return max(0.0, min(100.0, round(value, 2)))


def parse_metrics(raw: str, observed_at: datetime) -> list[dict[str, Any]]:
    sections = _sections(raw)
    metrics: list[dict[str, Any]] = []

    cpu_line = (sections.get("__OPS_CPU__") or "").split()
    if len(cpu_line) >= 15:
        try:
            metrics.append(
                {
                    "metric": CPU_METRIC,
                    "value": _clamp(100.0 - float(cpu_line[14])),
                    "unit": "percent",
                    "dimensions": {},
                }
            )
        except ValueError:
            pass

    mem = {}
    for line in (sections.get("__OPS_MEM__") or "").splitlines():
        key, _, value = line.partition(":")
        parts = value.split()
        if parts and parts[0].isdigit():
            mem[key.strip()] = float(parts[0])
    total = mem.get("MemTotal")
    available = mem.get("MemAvailable")
    if total and available is not None:
        metrics.append(
            {
                "metric": MEMORY_METRIC,
                "value": _clamp((total - available) / total * 100.0),
                "unit": "percent",
                "dimensions": {},
            }
        )

    load_line = (sections.get("__OPS_LOAD__") or "").split()
    if load_line:
        try:
            metrics.append(
                {
                    "metric": LOAD_METRIC,
                    "value": round(float(load_line[0]), 2),
                    "unit": "load",
                    "dimensions": {},
                }
            )
        except ValueError:
            pass

    disks: dict[str, dict[str, Any]] = {}
    for line in (sections.get("__OPS_DF__") or "").splitlines():
        parts = line.split()
        if len(parts) < 7 or not parts[5].endswith("%"):
            continue
        filesystem, fstype = parts[0], parts[1]
        mount = " ".join(parts[6:])
        if is_noise_disk_mount(mount, fstype):
            continue
        try:
            percent = float(parts[5].rstrip("%"))
        except ValueError:
            continue
        # 同一设备在 df 里可能出现多次（bind mount），使用率相同，只留最短挂载点
        key = filesystem or f"mount:{mount}"
        existing = disks.get(key)
        if existing is None or len(mount) < len(str(existing["dimensions"]["mount"])):
            disks[key] = {
                "metric": DISK_METRIC,
                "value": _clamp(percent),
                "unit": "percent",
                "dimensions": {"mount": mount, "filesystem": filesystem},
            }
    metrics.extend(disks.values())

    failed_text = (sections.get("__OPS_FAILED__") or "").strip().splitlines()
    if failed_text:
        try:
            count = int(failed_text[-1].strip())
        except ValueError:
            count = -1
        if count >= 0:
            metrics.append(
                {
                    "metric": FAILED_SERVICES_METRIC,
                    "value": float(count),
                    "unit": "count",
                    "dimensions": {},
                }
            )

    return [
        {
            **item,
            "observed_at": observed_at,
            "source": "ssh",
        }
        for item in metrics
    ]


def sample_server(
    settings: Settings,
    server_id: str,
    *,
    observed_at: datetime | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    if server_id not in (getattr(settings, "target_hosts", ()) or ()):
        raise ValueError(f"主机 {server_id} 不在授权列表")
    target = find_target(settings, server_id)
    when = observed_at or _now()
    try:
        raw = run_remote(
            target,
            server_id,
            MONITOR_COMMAND,
            timeout=int(getattr(settings, "monitoring_timeout_seconds", 10) or 10),
            max_output_chars=100_000,
        )
    except Exception as exc:
        return [], f"{type(exc).__name__}: {exc}"[:500]
    metrics = parse_metrics(raw or "", when)
    if not metrics:
        return [], "没有解析到指标"
    return metrics, None


def _dimensions_key(dimensions: dict[str, Any] | None) -> str:
    return json.dumps(dimensions or {}, sort_keys=True, ensure_ascii=False)


def _fingerprint(
    workspace_id: str,
    server_id: str,
    rule_id: str,
    dimensions: dict[str, Any] | None,
) -> str:
    raw = f"{workspace_id}|{server_id}|{rule_id}|{_dimensions_key(dimensions)}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _breached(value: float, rule: Any) -> bool:
    if rule.comparator == ">=":
        return value >= float(rule.threshold)
    return value > float(rule.threshold)


def _recovered(value: float, rule: Any) -> bool:
    if rule.recovery_threshold is None:
        return False
    limit = float(rule.recovery_threshold)
    if rule.comparator == ">=":
        return value < limit
    return value <= limit


def _latest_by_series(
    samples: list[Any],
) -> dict[str, tuple[str, dict[str, Any], float]]:
    latest: dict[str, tuple[str, dict[str, Any], float]] = {}
    for sample in samples:
        key = f"{sample.metric}|{_dimensions_key(sample.dimensions)}"
        if key not in latest:
            latest[key] = (
                sample.metric,
                dict(sample.dimensions or {}),
                float(sample.value),
            )
    return latest


def _rule_specificity(rule: Any) -> int:
    if getattr(rule, "path_glob", None):
        return 3
    if getattr(rule, "server_id", None):
        return 2
    if getattr(rule, "workspace_id", None):
        return 1
    return 0


def evaluate_alerts(
    repo: Any,
    *,
    workspace_id: str,
    server_id: str,
    rules: list[Any] | None = None,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """按连续阈值更新告警状态；返回状态变化列表。"""
    ensure_default_alert_rules(repo)
    active_rules = rules or repo.list_alert_rules(enabled_only=True)
    applicable = [
        rule
        for rule in active_rules
        if (not rule.workspace_id or rule.workspace_id == workspace_id)
        and (not getattr(rule, "server_id", None) or rule.server_id == server_id)
    ]
    by_metric: dict[str, list[Any]] = {}
    for rule in applicable:
        by_metric.setdefault(rule.metric, []).append(rule)
    effective_rules: list[Any] = []
    for group in by_metric.values():
        top = max(_rule_specificity(rule) for rule in group)
        effective_rules.extend(
            rule for rule in group if _rule_specificity(rule) == top
        )
    current = now or _now()
    transitions: list[dict[str, Any]] = []
    for rule in effective_rules:
        if rule.workspace_id and rule.workspace_id != workspace_id:
            continue
        consecutive = max(1, int(rule.consecutive or 1))
        samples = repo.list_metric_samples(
            workspace_id=workspace_id,
            server_id=server_id,
            metric=rule.metric,
            limit=max(50, consecutive * 10),
        )
        if not samples:
            continue
        groups: dict[str, list[Any]] = {}
        for sample in samples:
            groups.setdefault(_dimensions_key(sample.dimensions), []).append(sample)
        for key, series in groups.items():
            window = series[:consecutive]
            if len(window) < consecutive:
                continue
            dimensions = dict(series[0].dimensions or {})
            path_glob = getattr(rule, "path_glob", None)
            if path_glob and not fnmatch.fnmatch(
                str(dimensions.get("mount") or dimensions.get("mountpoint") or ""),
                path_glob,
            ):
                continue
            fingerprint = _fingerprint(workspace_id, server_id, rule.id, dimensions)
            instance = repo.get_alert_by_fingerprint(workspace_id, fingerprint)
            firing = all(_breached(float(item.value), rule) for item in window)
            recovered = all(_recovered(float(item.value), rule) for item in window)
            latest_value = float(series[0].value)
            if firing:
                if instance is None:
                    instance = repo.create_alert_instance(
                        workspace_id=workspace_id,
                        server_id=server_id,
                        rule_id=rule.id,
                        fingerprint=fingerprint,
                        metric=rule.metric,
                        dimensions=dimensions,
                        severity=rule.severity,
                        condition_state="firing",
                        workflow_state="open",
                        value=latest_value,
                        threshold=float(rule.threshold),
                        first_fired_at=current,
                        last_fired_at=current,
                        last_value_at=series[0].observed_at,
                    )
                    transitions.append({"alert": instance, "event": "firing"})
                elif instance.condition_state != "firing":
                    instance = repo.update_alert_instance(
                        instance.id,
                        condition_state="firing",
                        workflow_state="open",
                        value=latest_value,
                        threshold=float(rule.threshold),
                        first_fired_at=current,
                        last_fired_at=current,
                        last_value_at=series[0].observed_at,
                        recovered_at=None,
                    )
                    transitions.append({"alert": instance, "event": "firing"})
                else:
                    repo.update_alert_instance(
                        instance.id,
                        value=latest_value,
                        last_fired_at=current,
                        last_value_at=series[0].observed_at,
                    )
            elif recovered and instance is not None and instance.condition_state == "firing":
                instance = repo.update_alert_instance(
                    instance.id,
                    condition_state="recovered",
                    value=latest_value,
                    last_value_at=series[0].observed_at,
                    recovered_at=current,
                )
                transitions.append({"alert": instance, "event": "recovered"})
            elif instance is not None and instance.condition_state == "firing":
                repo.update_alert_instance(
                    instance.id,
                    value=latest_value,
                    last_value_at=series[0].observed_at,
                )
    return transitions


def render_monitoring_page(
    repo: Any, workspace_id: str, server_id: str
) -> tuple[str, datetime | None]:
    """生成 Wiki 监控页；数据来自指标样本与告警实例，不调用模型。"""
    samples = repo.recent_metric_samples(
        workspace_id=workspace_id, server_id=server_id, limit=500
    )
    header = (
        f"# {server_id} · 监控与健康\n\n"
        f"> 最后采样：{samples[0].observed_at.isoformat() if samples else '尚未采集'}\n"
        "> 轻量采样只读取系统指标；没有外部监控平台时不推断外部可达性。\n"
    )
    if not samples:
        return (
            header
            + "\n> 监控已启用，但尚无采样数据。Worker 运行后会按间隔写入指标。\n"
        ), None
    latest = _latest_by_series(samples)
    parts = [header, "### 指标摘要\n\n"]
    labels = {
        CPU_METRIC: ("CPU", "%"),
        MEMORY_METRIC: ("内存", "%"),
        LOAD_METRIC: ("负载 1m", ""),
        FAILED_SERVICES_METRIC: ("失败服务", "个"),
        SAMPLE_FAILED_METRIC: ("采样失败", ""),
    }
    rows = []
    for metric, (label, unit) in labels.items():
        for item_metric, _dimensions, value in latest.values():
            if item_metric != metric:
                continue
            rows.append([label, f"{value:g}{unit}"])
            break
    if rows:
        parts.append("| 指标 | 最新值 |\n|---|---|\n")
        parts.extend(f"| {label} | {value} |\n" for label, value in rows)
    disk_rows = []
    for metric, dimensions, value in latest.values():
        if metric != DISK_METRIC:
            continue
        mount = str(dimensions.get("mount") or dimensions.get("mountpoint") or "")
        filesystem = str(dimensions.get("filesystem") or dimensions.get("device") or "")
        if not mount or is_noise_disk_mount(mount, filesystem):
            continue
        disk_rows.append([mount, filesystem or "—", f"{value:g}%"])
    if disk_rows:
        parts.append("\n### 磁盘\n\n| 挂载点 | 文件系统 | 使用率 |\n|---|---|---|\n")
        parts.extend(f"| {mount} | {filesystem} | {value} |\n" for mount, filesystem, value in disk_rows)
    alerts = repo.list_alert_instances(
        workspace_id=workspace_id, server_id=server_id, limit=50
    )
    active = [
        item
        for item in alerts
        if item.condition_state in {"firing", "unknown"}
        and item.workflow_state not in {"resolved", "suppressed"}
    ]
    parts.append("\n### 活动告警\n\n")
    if active:
        rule_names = {
            rule.id: rule.name
            for rule in repo.list_alert_rules(enabled_only=False)
        }
        for item in active:
            dimensions = json.dumps(item.dimensions or {}, ensure_ascii=False)
            parts.append(
                f"- **{rule_names.get(item.rule_id, item.metric)}**"
                f"（{item.severity}）：{item.value:g} / 阈值 {item.threshold:g}"
                f"{' ' + dimensions if dimensions != '{}' else ''}"
                f"；最近触发 {item.last_fired_at.isoformat() if item.last_fired_at else '—'}\n"
            )
    else:
        parts.append("> 当前没有活动告警。\n")
    return "".join(parts), samples[0].observed_at


def _notification_allowed(
    instance: Any, event: str, cooldown_minutes: int, now: datetime
) -> bool:
    if event == "recovered":
        return True
    if instance.last_notified_at is None:
        return True
    return now - instance.last_notified_at >= timedelta(minutes=cooldown_minutes)


def _notify_transition(
    repo: Any,
    notifier: Any,
    transition: dict[str, Any],
    *,
    workspace_id: str,
    cooldown_minutes: int,
    now: datetime,
    diagnostic_run_id: str | None = None,
) -> bool:
    if notifier is None:
        return False
    alert = transition["alert"]
    event = transition["event"]
    if not _notification_allowed(alert, event, cooldown_minutes, now):
        return False
    state = "触发" if event == "firing" else "恢复"
    dimensions = json.dumps(alert.dimensions or {}, ensure_ascii=False)
    title = f"[Ops Agent] 告警{state} · {alert.server_id}"
    content = (
        f"项目：{workspace_id}\n"
        f"服务器：{alert.server_id}\n"
        f"指标：{alert.metric} {dimensions}\n"
        f"当前值：{alert.value}（阈值 {alert.threshold}）\n"
        f"状态：{alert.condition_state}\n"
        f"时间：{now.isoformat(timespec='seconds')}\n"
    )
    if diagnostic_run_id:
        content += f"已启动只读排查 Run：{diagnostic_run_id}\n"
    try:
        results = notifier.notify(
            "alert",
            title=title,
            content=content,
            workspace_id=workspace_id,
            server_id=alert.server_id,
            severity=getattr(alert, "severity", None),
            metric=getattr(alert, "metric", None),
        )
    except Exception:
        return False
    ok = any(item.get("ok") for item in results)
    if ok:
        repo.mark_alert_notified(alert.id)
    return ok


def _diagnostic_prompt(
    repo: Any,
    alert: Any,
    rule_name: str,
    workspace_id: str,
    now: datetime,
) -> str:
    lines = [
        "你是只读运维排查助手。以下告警刚刚触发，请基于真实采集数据判断原因。",
        "",
        f"项目：{workspace_id}",
        f"服务器：{alert.server_id}",
        f"规则：{rule_name}",
        f"指标：{alert.metric} {json.dumps(alert.dimensions or {}, ensure_ascii=False)}",
        f"当前值：{alert.value}，阈值：{alert.threshold}",
        f"触发时间：{now.isoformat(timespec='seconds')}",
        "",
        "最近指标样本：",
    ]
    for sample in repo.recent_metric_samples(
        workspace_id=workspace_id, server_id=alert.server_id, limit=20
    ):
        lines.append(
            f"- {sample.metric} {json.dumps(sample.dimensions or {}, ensure_ascii=False)}"
            f" = {sample.value} @ {sample.observed_at.isoformat()}"
        )
    lines.append("")
    lines.append("已知事实：")
    facts = repo.list_facts(workspace_id, alert.server_id)
    for fact in facts[:15]:
        value = (
            json.dumps(fact.value, ensure_ascii=False)
            if not isinstance(fact.value, str)
            else fact.value
        )
        lines.append(f"- {fact.category}/{fact.fact_key}: {value[:200]}")
    lines.extend(
        [
            "",
            "要求：",
            "1. 只能使用只读工具核查，禁止执行任何写操作、变更、重启、删除。",
            "2. 给出可能原因、支撑证据和下一步建议；不要假设未采集到的事实。",
            "3. 如果证据不足，明确说明还需要哪些只读检查。",
        ]
    )
    return "\n".join(lines)


def maybe_start_diagnostic(
    repo: Any,
    settings: Any,
    settings_service: Any,
    *,
    alert: Any,
    rule_name: str,
    workspace_id: str,
    now: datetime,
) -> str | None:
    """按开关与冷却时间为新触发的告警创建（或复用）只读排查 Run。

    冷却按「服务器」维度生效：同一服务器上已有多条规则触发时，只跑一个排查 Run，
    后续告警链接到同一个 Run，避免重复消耗模型调用。
    """
    if not getattr(settings, "monitoring_auto_investigate", False):
        return None
    if settings_service is None:
        return None
    cooldown = max(
        1,
        int(getattr(settings, "monitoring_auto_investigate_cooldown_minutes", 30) or 30),
    )
    if alert.last_diagnosed_at is not None and (
        now - alert.last_diagnosed_at < timedelta(minutes=cooldown)
    ):
        return None
    try:
        status = settings_service.get_status()
    except Exception:
        return None
    if not status.get("model_configured"):
        return None
    # 同一服务器已有排队/运行中的排查 Run 时复用它，避免多条规则各建一个
    finder = getattr(repo, "find_active_alert_diagnostic", None)
    if finder is not None:
        existing = finder(
            workspace_id=workspace_id,
            server_id=alert.server_id,
            since=now - timedelta(minutes=cooldown),
        )
        if existing is not None:
            repo.update_alert_instance(
                alert.id,
                diagnostic_run_id=existing.id,
                last_diagnosed_at=now,
            )
            return existing.id
    prompt = _diagnostic_prompt(repo, alert, rule_name, workspace_id, now)
    session = repo.create_session(
        title=f"告警排查 · {alert.server_id} · {rule_name}",
        workspace_id=workspace_id,
        project_alias=alert.server_id,
        permission_mode="auto",
        share_memory=False,
    )
    run = repo.create_run(session.id, prompt, read_only=True)
    repo.update_alert_instance(
        alert.id,
        diagnostic_run_id=run.id,
        last_diagnosed_at=now,
    )
    return run.id


def escalate_alerts(
    repo: Any,
    settings: Any,
    notifier: Any = None,
    *,
    now: datetime | None = None,
    workspace_id: str | None = None,
    limit: int = 200,
) -> dict[str, Any]:
    """把「firing 且仍未确认」的告警按策略升级到下一级渠道。

    策略按 `after_minutes` 升序形成第 1..N 级；告警的 `escalation_level` 记录已升到第几级。
    项目级策略存在时覆盖全局策略；升级通知显式指定渠道，绕过常规路由。
    """
    current = now or _now()
    result: dict[str, Any] = {"escalated": 0, "errors": []}
    if notifier is None:
        return result
    rules = repo.list_alert_escalation_rules(enabled_only=True)
    if not rules:
        return result
    by_project: dict[str, list[Any]] = {}
    global_rules: list[Any] = []
    for rule in rules:
        if rule.workspace_id:
            by_project.setdefault(rule.workspace_id, []).append(rule)
        else:
            global_rules.append(rule)

    alerts = repo.list_alerts_for_escalation(limit=limit)
    for alert in alerts:
        if workspace_id and alert.workspace_id != workspace_id:
            continue
        candidates = sorted(
            by_project.get(alert.workspace_id) or global_rules,
            key=lambda item: int(item.after_minutes or 0),
        )
        level = int(getattr(alert, "escalation_level", 0) or 0)
        if not candidates or level >= len(candidates):
            continue
        rule = candidates[level]
        fired_at = alert.first_fired_at or alert.last_fired_at
        if fired_at is None:
            continue
        elapsed_minutes = (current - fired_at).total_seconds() / 60
        if elapsed_minutes < float(rule.after_minutes or 0):
            continue
        dimensions = json.dumps(alert.dimensions or {}, ensure_ascii=False)
        title = f"[Ops Agent] 告警升级（第 {level + 1} 级） · {alert.server_id}"
        content = (
            f"项目：{alert.workspace_id}\n"
            f"服务器：{alert.server_id}\n"
            f"指标：{alert.metric} {dimensions}\n"
            f"当前值：{alert.value}（阈值 {alert.threshold}）\n"
            f"级别：{alert.severity}；已持续 {int(elapsed_minutes)} 分钟仍未确认\n"
            f"升级策略：{rule.name}（触发线 {rule.after_minutes} 分钟）\n"
            f"首次触发：{fired_at.isoformat(timespec='seconds')}\n"
            "请尽快确认或处理；确认后不再升级。"
        )
        try:
            results = notifier.notify(
                "alert",
                title=title,
                content=content,
                channel_ids=list(rule.channel_ids or []),
            )
        except Exception as exc:  # noqa: BLE001 - 单个告警失败不影响其他
            result["errors"].append(
                {"alert_id": alert.id, "error": f"升级通知失败：{exc}"}
            )
            continue
        if not any(item.get("ok") for item in results):
            result["errors"].append(
                {"alert_id": alert.id, "error": "升级通知未送达任何渠道"}
            )
            continue
        repo.update_alert_instance(
            alert.id,
            escalation_level=level + 1,
            last_escalated_at=current,
        )
        result["escalated"] += 1
    return result


def _apply_transitions(
    repo: Any,
    settings: Any,
    settings_service: Any,
    notifier: Any,
    *,
    workspace_id: str,
    server_id: str,
    transitions: list[dict[str, Any]],
    rule_names: dict[str, str],
    now: datetime,
) -> tuple[int, list[dict[str, str]]]:
    """告警状态变化：按需启动只读排查并发送通知；返回（通知数, 错误）。"""
    notifications = 0
    errors: list[dict[str, str]] = []
    for transition in transitions:
        diagnostic_run_id = None
        if transition["event"] == "firing":
            try:
                diagnostic_run_id = maybe_start_diagnostic(
                    repo,
                    settings,
                    settings_service,
                    alert=transition["alert"],
                    rule_name=rule_names.get(
                        transition["alert"].rule_id,
                        transition["alert"].metric,
                    ),
                    workspace_id=workspace_id,
                    now=now,
                )
            except Exception as exc:
                errors.append(
                    {
                        "server_id": server_id,
                        "error": f"启动自动排查失败：{type(exc).__name__}: {exc}",
                    }
                )
            try:
                from ops_agent.ops.remediation import maybe_auto_remediate

                maybe_auto_remediate(
                    repo,
                    settings,
                    workspace_id=workspace_id,
                    server_id=server_id,
                    alert=transition["alert"],
                    now=now,
                )
            except Exception as exc:
                errors.append(
                    {
                        "server_id": server_id,
                        "error": f"自动处置失败：{type(exc).__name__}: {exc}",
                    }
                )
        if _notify_transition(
            repo,
            notifier,
            transition,
            workspace_id=workspace_id,
            cooldown_minutes=int(
                getattr(settings, "monitoring_notification_cooldown_minutes", 30) or 30
            ),
            now=now,
            diagnostic_run_id=diagnostic_run_id,
        ):
            notifications += 1
    return notifications, errors


def sample_project(
    repo: Any,
    settings: Settings,
    *,
    workspace_id: str,
    notifier: Any = None,
    settings_service: Any = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    current = now or _now()
    ensure_default_alert_rules(repo)
    rules = repo.list_alert_rules(enabled_only=True, workspace_id=workspace_id)
    rule_names = {rule.id: rule.name for rule in rules}
    allowed = resolve_server_scope(repo, settings, workspace_id=workspace_id)
    servers: list[str] = []
    errors: list[dict[str, str]] = []
    transitions_count = 0
    samples_count = 0
    notifications = 0
    for server_id in allowed:
        had_samples = repo.latest_sample_at(workspace_id, server_id) is not None
        metrics, error = sample_server(settings, server_id, observed_at=current)
        if error:
            metrics = []
            errors.append({"server_id": server_id, "error": error})
        metrics.append(
            {
                "metric": SAMPLE_FAILED_METRIC,
                "value": 1.0 if error else 0.0,
                "unit": "count",
                "dimensions": {},
                "observed_at": current,
                "source": "ssh",
            }
        )
        try:
            repo.add_metric_samples(
                [{**item, "workspace_id": workspace_id, "server_id": server_id} for item in metrics]
            )
        except Exception as exc:
            errors.append(
                {"server_id": server_id, "error": f"存储指标失败：{type(exc).__name__}: {exc}"}
            )
            continue
        samples_count += len(metrics)
        servers.append(server_id)
        try:
            transitions = evaluate_alerts(
                repo,
                workspace_id=workspace_id,
                server_id=server_id,
                rules=rules,
                now=current,
            )
        except Exception as exc:
            errors.append(
                {"server_id": server_id, "error": f"告警评估失败：{type(exc).__name__}: {exc}"}
            )
            transitions = []
        transitions_count += len(transitions)
        notified, transition_errors = _apply_transitions(
            repo,
            settings,
            settings_service,
            notifier,
            workspace_id=workspace_id,
            server_id=server_id,
            transitions=transitions,
            rule_names=rule_names,
            now=current,
        )
        notifications += notified
        errors.extend(transition_errors)
        if transitions or not had_samples:
            try:
                refresh_server_wiki(repo, workspace_id, server_id)
                workspace = repo.get_workspace(workspace_id)
                refresh_project_wiki(
                    repo,
                    workspace_id,
                    getattr(workspace, "name", None) or "项目",
                )
            except Exception as exc:
                errors.append(
                    {
                        "server_id": server_id,
                        "error": f"刷新 Wiki 失败：{type(exc).__name__}: {exc}",
                    }
                )
    return {
        "workspace_id": workspace_id,
        "servers": servers,
        "sample_count": samples_count,
        "transitions": transitions_count,
        "notifications": notifications,
        "errors": errors,
    }


def _bucket_start(value: datetime, bucket: str) -> datetime:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    value = value.astimezone(timezone.utc)
    if bucket == "hour":
        return value.replace(minute=0, second=0, microsecond=0)
    return value.replace(hour=0, minute=0, second=0, microsecond=0)


def _aggregate_raw(samples: list[Any], bucket: str) -> list[dict[str, Any]]:
    groups: dict[tuple[Any, ...], dict[str, Any]] = {}
    for sample in samples:
        key = (
            sample.workspace_id,
            sample.server_id,
            sample.metric,
            _dimensions_key(sample.dimensions),
            _bucket_start(sample.observed_at, bucket),
        )
        group = groups.setdefault(
            key,
            {
                "workspace_id": sample.workspace_id,
                "server_id": sample.server_id,
                "metric": sample.metric,
                "dimensions": dict(sample.dimensions or {}),
                "dimensions_key": _dimensions_key(sample.dimensions),
                "bucket": bucket,
                "bucket_start": key[4],
                "values": [],
                "unit": sample.unit,
                "source": sample.source,
            },
        )
        group["values"].append(float(sample.value))
    rows = []
    for group in groups.values():
        values = group.pop("values")
        group["value_avg"] = round(sum(values) / len(values), 4)
        group["value_min"] = min(values)
        group["value_max"] = max(values)
        group["sample_count"] = len(values)
        rows.append(group)
    return rows


def _aggregate_hourly_to_daily(rollups: list[Any]) -> list[dict[str, Any]]:
    groups: dict[tuple[Any, ...], dict[str, Any]] = {}
    for item in rollups:
        key = (
            item.workspace_id,
            item.server_id,
            item.metric,
            item.dimensions_key,
            _bucket_start(item.bucket_start, "day"),
        )
        group = groups.setdefault(
            key,
            {
                "workspace_id": item.workspace_id,
                "server_id": item.server_id,
                "metric": item.metric,
                "dimensions": dict(item.dimensions or {}),
                "dimensions_key": item.dimensions_key,
                "bucket": "day",
                "bucket_start": key[4],
                "weighted": 0.0,
                "count": 0,
                "value_min": item.value_min,
                "value_max": item.value_max,
                "unit": item.unit,
                "source": item.source,
            },
        )
        count = int(item.sample_count or 0)
        group["weighted"] += float(item.value_avg) * count
        group["count"] += count
        group["value_min"] = min(group["value_min"], float(item.value_min))
        group["value_max"] = max(group["value_max"], float(item.value_max))
    rows = []
    for group in groups.values():
        weighted = group.pop("weighted")
        count = group.pop("count")
        group["value_avg"] = round(weighted / count, 4) if count else 0.0
        group["sample_count"] = count
        rows.append(group)
    return rows


def maintain_metrics(repo: Any, settings: Any = None, *, now: datetime | None = None) -> dict[str, Any]:
    """小时/天聚合与保留清理；重复执行幂等。"""
    current = now or _now()
    raw_hours = max(1, int(getattr(settings, "monitoring_raw_retention_hours", 24) or 24))
    hourly_days = max(1, int(getattr(settings, "monitoring_hourly_retention_days", 30) or 30))
    daily_days = max(1, int(getattr(settings, "monitoring_daily_retention_days", 365) or 365))

    raw_start = current - timedelta(hours=max(25, raw_hours + 1))
    raw_samples = repo.list_metric_samples_between(start=raw_start, end=current)
    hourly_rows = _aggregate_raw(raw_samples, "hour")
    hour_window_start = _bucket_start(raw_start, "hour")
    hour_window_end = _bucket_start(current, "hour") + timedelta(hours=1)
    repo.replace_metric_rollups(
        bucket="hour",
        start=hour_window_start,
        end=hour_window_end,
        rows=hourly_rows,
    )

    hourly_start = current - timedelta(days=max(32, hourly_days + 2))
    hourly = repo.list_metric_rollups_between(
        start=hourly_start, end=current, bucket="hour"
    )
    daily_rows = _aggregate_hourly_to_daily(hourly)
    day_window_start = _bucket_start(hourly_start, "day")
    day_window_end = _bucket_start(current, "day") + timedelta(days=1)
    repo.replace_metric_rollups(
        bucket="day",
        start=day_window_start,
        end=day_window_end,
        rows=daily_rows,
    )

    pruned = repo.prune_metric_data(
        raw_before=current - timedelta(hours=raw_hours),
        hourly_before=current - timedelta(days=hourly_days),
        daily_before=current - timedelta(days=daily_days),
    )
    return {
        "hourly_rollups": len(hourly_rows),
        "daily_rollups": len(daily_rows),
        "pruned": pruned,
    }


def sample_all_projects(
    repo: Any,
    settings: Settings,
    *,
    settings_service: Any = None,
    notifier: Any = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    operational = (
        settings_service.resolve_operational_settings(settings)
        if settings_service is not None
        else settings
    )
    results: list[dict[str, Any]] = []
    for workspace in repo.list_workspaces():
        if getattr(workspace, "archived_at", None) is not None:
            continue
        if not getattr(workspace, "enabled", True):
            continue
        if not resolve_server_scope(repo, operational, workspace_id=workspace.id):
            continue
        results.append(
            sample_project(
                repo,
                operational,
                workspace_id=workspace.id,
                notifier=notifier,
                settings_service=settings_service,
                now=now,
            )
        )
    return {
        "projects": len(results),
        "servers": sum(len(item["servers"]) for item in results),
        "sample_count": sum(item["sample_count"] for item in results),
        "transitions": sum(item["transitions"] for item in results),
        "notifications": sum(item["notifications"] for item in results),
        "errors": [error for item in results for error in item["errors"]],
        "details": results,
    }
