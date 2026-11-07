"""P1 监控：指标解析、阈值状态机、采样与 Wiki 投影。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.config import Settings
from ops_agent.ops import monitoring
from ops_agent.ops.monitoring import (
    CPU_METRIC,
    DISK_METRIC,
    SAMPLE_FAILED_METRIC,
    ensure_default_alert_rules,
    evaluate_alerts,
    maintain_metrics,
    parse_metrics,
    sample_project,
)
from ops_agent.repo import SqlRepository

NOW = datetime(2026, 10, 26, 12, 0, tzinfo=timezone.utc)


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _workspace(repo: SqlRepository) -> str:
    workspace = repo.create_workspace(
        name="project", description=None, folders=[], instructions=None
    )
    repo.add_project_resource(workspace.id, "web-1")
    return workspace.id


def _settings(**overrides) -> Settings:
    values = {
        "target_hosts": ("web-1",),
        "monitoring_enabled": True,
    }
    values.update(overrides)
    return Settings(**values)


def _add(
    repo: SqlRepository,
    workspace_id: str,
    metric: str,
    value: float,
    when: datetime,
    dimensions: dict[str, Any] | None = None,
    server_id: str = "web-1",
) -> None:
    repo.add_metric_samples(
        [
            {
                "workspace_id": workspace_id,
                "server_id": server_id,
                "metric": metric,
                "dimensions": dimensions or {},
                "value": float(value),
                "unit": "percent",
                "source": "ssh",
                "observed_at": when,
            }
        ]
    )


def _rule(repo: SqlRepository, metric: str):
    return next(
        item for item in repo.list_alert_rules() if item.metric == metric
    )


def test_parse_metrics_reads_cpu_memory_disk_and_load() -> None:
    raw = """__OPS_CPU__
 1  0  0 1000 200 300 0 0 0 0 100 200  5  3 92  0  0
__OPS_MEM__
MemTotal:       1000 kB
MemFree:         100 kB
MemAvailable:    200 kB
__OPS_LOAD__
0.42 0.30 0.20 1/100 1234
__OPS_DF__
/dev/sda1 ext4 100000 85000 15000 85% /
tmpfs tmpfs 1000 100 900 10% /run
__OPS_FAILED__
2"""
    metrics = {item["metric"]: item for item in parse_metrics(raw, NOW)}
    assert metrics[CPU_METRIC]["value"] == 8.0
    assert metrics["memory.percent"]["value"] == 80.0
    assert metrics["load.1"]["value"] == 0.42
    assert metrics[DISK_METRIC]["value"] == 85.0
    assert metrics[DISK_METRIC]["dimensions"]["mount"] == "/"
    assert metrics["services.failed_count"]["value"] == 2.0


def test_parse_metrics_skips_container_and_firmware_mounts() -> None:
    raw = """__OPS_CPU__
 1  0  0 1000 200 300 0 0 0 0 100 200  5  3 92  0  0
__OPS_MEM__
MemTotal:       1000 kB
MemFree:         100 kB
MemAvailable:    200 kB
__OPS_LOAD__
0.42 0.30 0.20 1/100 1234
__OPS_DF__
overlay overlay 100000 45000 55000 45% /var/lib/docker/overlay2/abc/merged
overlay overlay 100000 45000 55000 45% /var/lib/docker/overlay2/def/merged
efivarfs efivarfs 1000 60 940 6% /sys/firmware/efi/efivars
/dev/sda1 ext4 100000 45000 55000 45% /
/dev/sda1 ext4 100000 45000 55000 45% /var/lib/docker/containers/bind
/dev/sda16 ext4 20000 4400 15600 22% /boot
/dev/sda15 vfat 1000 70 930 7% /boot/efi
__OPS_FAILED__
0"""
    disks = [
        (item["dimensions"]["mount"], item["value"])
        for item in parse_metrics(raw, NOW)
        if item["metric"] == DISK_METRIC
    ]
    assert disks == [("/", 45.0), ("/boot", 22.0), ("/boot/efi", 7.0)]


def test_cpu_alert_fires_dedupes_and_recovers() -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    ensure_default_alert_rules(repo)

    for minute, value in enumerate((95, 96, 97)):
        _add(repo, workspace_id, CPU_METRIC, value, NOW + timedelta(minutes=minute))
    transitions = evaluate_alerts(
        repo, workspace_id=workspace_id, server_id="web-1", now=NOW + timedelta(minutes=2)
    )
    assert [item["event"] for item in transitions] == ["firing"]
    alerts = repo.list_alert_instances(workspace_id=workspace_id, active_only=True)
    assert len(alerts) == 1
    assert alerts[0].condition_state == "firing"

    assert evaluate_alerts(
        repo, workspace_id=workspace_id, server_id="web-1", now=NOW + timedelta(minutes=3)
    ) == []
    assert len(repo.list_alert_instances(workspace_id=workspace_id)) == 1

    for index, value in enumerate((78, 79, 80), start=3):
        _add(
            repo,
            workspace_id,
            CPU_METRIC,
            value,
            NOW + timedelta(minutes=index),
        )
    transitions = evaluate_alerts(
        repo, workspace_id=workspace_id, server_id="web-1", now=NOW + timedelta(minutes=5)
    )
    assert [item["event"] for item in transitions] == ["recovered"]
    assert repo.count_active_alerts(workspace_id) == 0


def test_no_recovery_above_recovery_threshold() -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    ensure_default_alert_rules(repo)
    for minute, value in enumerate((95, 96, 97)):
        _add(repo, workspace_id, CPU_METRIC, value, NOW + timedelta(minutes=minute))
    evaluate_alerts(repo, workspace_id=workspace_id, server_id="web-1", now=NOW)

    for index, value in enumerate((88, 87, 86), start=3):
        _add(repo, workspace_id, CPU_METRIC, value, NOW + timedelta(minutes=index))
    transitions = evaluate_alerts(
        repo, workspace_id=workspace_id, server_id="web-1", now=NOW + timedelta(minutes=5)
    )
    assert transitions == []
    alert = repo.list_alert_instances(workspace_id=workspace_id, active_only=True)[0]
    assert alert.condition_state == "firing"


def test_disk_alert_is_per_mount() -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    ensure_default_alert_rules(repo)
    for minute in range(2):
        when = NOW + timedelta(minutes=minute)
        _add(
            repo,
            workspace_id,
            DISK_METRIC,
            90,
            when,
            {"mount": "/", "filesystem": "/dev/sda1"},
        )
        _add(
            repo,
            workspace_id,
            DISK_METRIC,
            60,
            when,
            {"mount": "/data", "filesystem": "/dev/sdb1"},
        )
    transitions = evaluate_alerts(
        repo, workspace_id=workspace_id, server_id="web-1", now=NOW
    )
    assert len(transitions) == 1
    assert transitions[0]["alert"].dimensions["mount"] == "/"


def test_unreachable_alert_after_three_failures() -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    ensure_default_alert_rules(repo)
    for minute in range(3):
        _add(
            repo,
            workspace_id,
            SAMPLE_FAILED_METRIC,
            1,
            NOW + timedelta(minutes=minute),
        )
    transitions = evaluate_alerts(
        repo, workspace_id=workspace_id, server_id="web-1", now=NOW
    )
    assert [item["event"] for item in transitions] == ["firing"]
    assert repo.count_active_alerts(workspace_id) == 1


class _Notifier:
    def __init__(self) -> None:
        self.events: list[str] = []
        self.contents: list[str] = []

    def notify(
        self,
        event: str,
        *,
        title: str,
        content: str,
        channel_ids=None,
        workspace_id=None,
        server_id=None,
        severity=None,
        metric=None,
    ):
        self.events.append(event)
        self.contents.append(content)
        self.last_routing = {
            "workspace_id": workspace_id,
            "server_id": server_id,
            "severity": severity,
            "metric": metric,
        }
        return [{"ok": True}]


class _SettingsService:
    def __init__(self, configured: bool = True) -> None:
        self.configured = configured

    def get_status(self) -> dict[str, Any]:
        return {"model_configured": self.configured}


def test_sample_project_stores_metrics_notifies_once_and_refreshes_wiki(monkeypatch) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    notifier = _Notifier()
    raw = """__OPS_CPU__
 1  0  0 1000 200 300 0 0 0 0 100 200  5  3  5  0  0
__OPS_MEM__
MemTotal:       1000 kB
MemAvailable:    500 kB
__OPS_LOAD__
0.10 0.10 0.10 1/100 1
__OPS_DF__
/dev/sda1 ext4 100000 10000 90000 10% /
__OPS_FAILED__
0"""
    monkeypatch.setattr(monitoring, "run_remote", lambda *a, **k: raw)
    for minute in range(3):
        result = sample_project(
            repo,
            _settings(),
            workspace_id=workspace_id,
            notifier=notifier,
            now=NOW + timedelta(minutes=minute),
        )
        assert result["errors"] == []
    assert notifier.events == ["alert"]
    # 告警通知必须带上路由上下文，否则路由规则无从匹配
    assert notifier.last_routing["workspace_id"] == workspace_id
    assert notifier.last_routing["server_id"] == "web-1"
    assert notifier.last_routing["severity"] in ("info", "warning", "critical")
    alert = repo.list_alert_instances(workspace_id=workspace_id, active_only=True)[0]
    assert alert.rule_id == _rule(repo, CPU_METRIC).id
    assert alert.condition_state == "firing"
    samples = repo.recent_metric_samples(
        workspace_id=workspace_id, server_id="web-1", limit=100
    )
    assert len(samples) == 18
    page = next(
        item
        for item in repo.list_wiki_pages(workspace_id, scope_type="server")
        if item.category == "handbook"
    )
    assert "## 监控与健康" in page.content_md
    assert "活动告警" in page.content_md
    assert "监控模块尚未启用" not in page.content_md


def test_metric_rollups_and_retention() -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    base = NOW - timedelta(hours=3)
    for minute, value in ((10, 10), (20, 20), (30, 30), (40, 40)):
        _add(repo, workspace_id, CPU_METRIC, value, base + timedelta(minutes=minute))
    before = NOW - timedelta(hours=4)
    first = maintain_metrics(repo, _settings(), now=NOW)
    assert first["hourly_rollups"] == 1
    assert first["daily_rollups"] == 1
    hourly = repo.list_metric_rollups_between(
        start=before, end=NOW, bucket="hour"
    )
    row = next(item for item in hourly if item.metric == CPU_METRIC)
    assert row.sample_count == 4
    assert row.value_avg == 25.0
    assert row.value_min == 10.0
    assert row.value_max == 40.0
    daily = repo.list_metric_rollups_between(
        start=NOW.replace(hour=0, minute=0, second=0, microsecond=0),
        end=NOW,
        bucket="day",
    )
    day_row = next(item for item in daily if item.metric == CPU_METRIC)
    assert day_row.sample_count == 4
    assert day_row.value_avg == 25.0

    second = maintain_metrics(repo, _settings(), now=NOW)
    assert second["hourly_rollups"] == 1
    assert second["daily_rollups"] == 1

    old_hour = (NOW - timedelta(days=40)).replace(minute=0, second=0, microsecond=0)
    old_day = (NOW - timedelta(days=400)).replace(hour=0, minute=0, second=0, microsecond=0)
    _add(repo, workspace_id, CPU_METRIC, 99, NOW - timedelta(hours=30))
    repo.replace_metric_rollups(
        bucket="hour",
        start=old_hour,
        end=old_hour + timedelta(hours=1),
        rows=[
            {
                "workspace_id": workspace_id,
                "server_id": "web-1",
                "metric": CPU_METRIC,
                "dimensions": {},
                "dimensions_key": "{}",
                "bucket": "hour",
                "bucket_start": old_hour,
                "value_avg": 50.0,
                "value_min": 50.0,
                "value_max": 50.0,
                "sample_count": 1,
                "unit": "percent",
                "source": "ssh",
            }
        ],
    )
    repo.replace_metric_rollups(
        bucket="day",
        start=old_day,
        end=old_day + timedelta(days=1),
        rows=[
            {
                "workspace_id": workspace_id,
                "server_id": "web-1",
                "metric": CPU_METRIC,
                "dimensions": {},
                "dimensions_key": "{}",
                "bucket": "day",
                "bucket_start": old_day,
                "value_avg": 50.0,
                "value_min": 50.0,
                "value_max": 50.0,
                "sample_count": 1,
                "unit": "percent",
                "source": "ssh",
            }
        ],
    )
    maintain_metrics(repo, _settings(), now=NOW)
    assert repo.list_metric_samples_between(
        start=NOW - timedelta(hours=40), end=NOW - timedelta(hours=29)
    ) == []
    assert repo.list_metric_rollups_between(
        start=old_hour, end=old_hour + timedelta(hours=1)
    ) == []
    assert repo.list_metric_rollups_between(
        start=old_day, end=old_day + timedelta(days=1)
    ) == []


HIGH_CPU_RAW = """__OPS_CPU__
 1  0  0 1000 200 300 0 0 0 0 100 200  5  3  5  0  0
__OPS_MEM__
MemTotal:       1000 kB
MemAvailable:    500 kB
__OPS_LOAD__
0.10 0.10 0.10 1/100 1
__OPS_DF__
/dev/sda1 ext4 100000 10000 90000 10% /
__OPS_FAILED__
0"""

LOW_CPU_RAW = """__OPS_CPU__
 1  0  0 1000 200 300 0 0 0 0 100 200  5  3 99  0  0
__OPS_MEM__
MemTotal:       1000 kB
MemAvailable:    900 kB
__OPS_LOAD__
0.10 0.10 0.10 1/100 1
__OPS_DF__
/dev/sda1 ext4 100000 10000 90000 10% /
__OPS_FAILED__
0"""


def _diagnostic_sessions(repo: SqlRepository) -> list[Any]:
    return [
        item
        for item in repo.list_sessions()
        if (item.title or "").startswith("告警排查")
    ]


def test_auto_investigation_creates_read_only_run(monkeypatch) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    notifier = _Notifier()
    monkeypatch.setattr(monitoring, "run_remote", lambda *a, **k: HIGH_CPU_RAW)
    settings = _settings(monitoring_auto_investigate=True)
    for minute in range(3):
        sample_project(
            repo,
            settings,
            workspace_id=workspace_id,
            notifier=notifier,
            settings_service=_SettingsService(),
            now=NOW + timedelta(minutes=minute),
        )
    sessions = _diagnostic_sessions(repo)
    assert len(sessions) == 1
    runs = repo.list_runs(sessions[0].id)
    assert len(runs) == 1
    assert runs[0].read_only is True
    assert "只读" in runs[0].question
    assert "web-1" in runs[0].question
    alert = repo.list_alert_instances(workspace_id=workspace_id, active_only=True)[0]
    assert alert.diagnostic_run_id == runs[0].id
    assert alert.last_diagnosed_at is not None
    assert any("已启动只读排查 Run" in item for item in notifier.contents)


def test_auto_investigation_respects_cooldown(monkeypatch) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    notifier = _Notifier()
    settings = _settings(monitoring_auto_investigate=True)
    calls = {"raw": HIGH_CPU_RAW}
    monkeypatch.setattr(monitoring, "run_remote", lambda *a, **k: calls["raw"])
    for minute in range(3):
        sample_project(
            repo,
            settings,
            workspace_id=workspace_id,
            notifier=notifier,
            settings_service=_SettingsService(),
            now=NOW + timedelta(minutes=minute),
        )
    assert len(_diagnostic_sessions(repo)) == 1

    calls["raw"] = LOW_CPU_RAW
    for minute in range(3, 6):
        sample_project(
            repo,
            settings,
            workspace_id=workspace_id,
            notifier=notifier,
            settings_service=_SettingsService(),
            now=NOW + timedelta(minutes=minute),
        )
    calls["raw"] = HIGH_CPU_RAW
    for minute in range(6, 9):
        sample_project(
            repo,
            settings,
            workspace_id=workspace_id,
            notifier=notifier,
            settings_service=_SettingsService(),
            now=NOW + timedelta(minutes=minute),
        )
    assert len(_diagnostic_sessions(repo)) == 1


def test_auto_investigation_off_by_default(monkeypatch) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    monkeypatch.setattr(monitoring, "run_remote", lambda *a, **k: HIGH_CPU_RAW)
    settings = _settings(monitoring_auto_investigate=False)
    for minute in range(3):
        sample_project(
            repo,
            settings,
            workspace_id=workspace_id,
            notifier=_Notifier(),
            settings_service=_SettingsService(),
            now=NOW + timedelta(minutes=minute),
        )
    assert _diagnostic_sessions(repo) == []


def test_read_only_flag_covers_scheduled_and_diagnostic_runs() -> None:
    from types import SimpleNamespace

    from ops_agent.worker import _run_is_read_only

    assert _run_is_read_only(
        SimpleNamespace(scheduled_task_id="task-1", read_only=False)
    )
    assert _run_is_read_only(
        SimpleNamespace(scheduled_task_id=None, read_only=True)
    )
    assert not _run_is_read_only(
        SimpleNamespace(scheduled_task_id=None, read_only=False)
    )


def test_updated_rule_threshold_takes_effect() -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    ensure_default_alert_rules(repo)
    rule = _rule(repo, CPU_METRIC)
    repo.update_alert_rule(rule.id, threshold=50.0, recovery_threshold=45.0)
    for minute in range(3):
        _add(
            repo,
            workspace_id,
            CPU_METRIC,
            60,
            NOW + timedelta(minutes=minute),
        )
    transitions = evaluate_alerts(
        repo,
        workspace_id=workspace_id,
        server_id="web-1",
        now=NOW + timedelta(minutes=2),
    )
    assert [item["event"] for item in transitions] == ["firing"]


def test_project_rule_overrides_global_for_same_metric() -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    ensure_default_alert_rules(repo)
    project_rule = repo.create_alert_rule(
        workspace_id=workspace_id,
        name="项目 CPU 阈值",
        metric=CPU_METRIC,
        comparator=">",
        threshold=50.0,
        recovery_threshold=45.0,
        consecutive=3,
        severity="warning",
        enabled=True,
        builtin=False,
    )
    for minute in range(3):
        _add(
            repo,
            workspace_id,
            CPU_METRIC,
            60,
            NOW + timedelta(minutes=minute),
        )
    transitions = evaluate_alerts(
        repo,
        workspace_id=workspace_id,
        server_id="web-1",
        now=NOW + timedelta(minutes=2),
    )
    assert len(transitions) == 1
    assert transitions[0]["alert"].rule_id == project_rule.id

def test_maybe_start_diagnostic_reuses_active_run() -> None:
    from ops_agent.ops.monitoring import maybe_start_diagnostic

    repo = _repo()
    workspace_id = _workspace(repo)
    settings = _settings(monitoring_auto_investigate=True)
    service = _SettingsService()
    rule = repo.create_alert_rule(
        workspace_id=workspace_id,
        name="CPU",
        metric="cpu.percent",
        comparator=">",
        threshold=90.0,
        recovery_threshold=80.0,
        consecutive=1,
        severity="critical",
        enabled=True,
        builtin=False,
    )
    first = repo.create_alert_instance(
        workspace_id=workspace_id,
        server_id="web-1",
        rule_id=rule.id,
        fingerprint="fp-a",
        metric="cpu.percent",
        dimensions={},
        severity="critical",
        condition_state="firing",
        workflow_state="open",
        value=95.0,
        threshold=90.0,
        first_fired_at=NOW,
        last_fired_at=NOW,
        last_value_at=NOW,
    )
    second = repo.create_alert_instance(
        workspace_id=workspace_id,
        server_id="web-1",
        rule_id=rule.id,
        fingerprint="fp-b",
        metric="memory.percent",
        dimensions={},
        severity="critical",
        condition_state="firing",
        workflow_state="open",
        value=95.0,
        threshold=90.0,
        first_fired_at=NOW,
        last_fired_at=NOW,
        last_value_at=NOW,
    )

    run_id = maybe_start_diagnostic(
        repo,
        settings,
        service,
        alert=first,
        rule_name="CPU",
        workspace_id=workspace_id,
        now=NOW,
    )
    assert run_id is not None

    # 第二条告警（同一服务器）在冷却窗口内复用同一个 Run
    reused = maybe_start_diagnostic(
        repo,
        settings,
        service,
        alert=repo.get_alert_instance(second.id),
        rule_name="内存",
        workspace_id=workspace_id,
        now=NOW,
    )
    assert reused == run_id
    assert len(_diagnostic_sessions(repo)) == 1
    assert repo.get_alert_instance(second.id).diagnostic_run_id == run_id
