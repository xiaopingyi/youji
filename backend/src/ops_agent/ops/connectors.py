"""外部监控数据源：把 Prometheus/Zabbix 指标汇入既有采样/告警链路。

只做「读」：按用户配置的查询取即时值，转成与 SSH 轻采样同构的指标样本
（`source="prometheus"` / `source="zabbix"`），再复用同一套阈值评估、去重、
通知与只读排查流程。
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any

import httpx

from ops_agent.ops.monitoring import (
    _apply_transitions,
    _now,
    ensure_default_alert_rules,
    evaluate_alerts,
    is_noise_disk_mount,
)

PROMETHEUS_TIMEOUT_SECONDS = 10.0
ZABBIX_TIMEOUT_SECONDS = 10.0
SUPPORTED_SOURCE_KINDS = ("prometheus", "zabbix")

DEFAULT_QUERIES: dict[str, str] = {
    "cpu.percent": (
        "100 - (avg by(instance) "
        '(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)'
    ),
    "memory.percent": (
        "(1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100"
    ),
    "disk.percent": (
        "max by(instance, mountpoint) ((1 - ("
        'node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"} / '
        'node_filesystem_size_bytes{fstype!~"tmpfs|overlay"})) * 100)'
    ),
    "load.1": "node_load1",
}

DEFAULT_ZABBIX_QUERIES: dict[str, str] = {
    "cpu.percent": "system.cpu.util",
    "memory.percent": "vm.memory.utilization",
    "disk.percent": "vfs.fs.size[*,pused]",
    "load.1": "system.cpu.load[percpu,avg1]",
}

UNIT_BY_METRIC = {
    "cpu.percent": "%",
    "memory.percent": "%",
    "mem.percent": "%",
    "disk.percent": "%",
    "load.1": "",
    "load.1m": "",
}


class ConnectorError(RuntimeError):
    pass


def prometheus_instant(
    base_url: str,
    promql: str,
    *,
    token: str | None = None,
    timeout: float = PROMETHEUS_TIMEOUT_SECONDS,
) -> list[dict[str, Any]]:
    """执行 Prometheus 即时查询，返回 [{instance, value, labels}]。"""
    url = f"{base_url.rstrip('/')}/api/v1/query"
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    try:
        response = httpx.get(
            url,
            params={"query": promql},
            headers=headers,
            timeout=timeout,
        )
    except httpx.HTTPError as exc:
        raise ConnectorError(f"请求 Prometheus 失败：{exc}") from exc
    if response.status_code >= 400:
        raise ConnectorError(f"Prometheus 返回 HTTP {response.status_code}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise ConnectorError("Prometheus 返回了无法解析的响应") from exc
    if payload.get("status") != "success":
        raise ConnectorError(
            f"Prometheus 查询失败：{payload.get('error') or payload.get('status')}"
        )
    data = payload.get("data") or {}
    rows: list[dict[str, Any]] = []
    for item in data.get("result") or []:
        labels = dict(item.get("metric") or {})
        instance = str(labels.get("instance") or labels.get("node") or "")
        pair = item.get("value") or []
        if len(pair) < 2:
            continue
        try:
            value = float(pair[1])
        except (TypeError, ValueError):
            continue
        rows.append({"instance": instance, "value": value, "labels": labels})
    return rows


def zabbix_request(
    base_url: str,
    method: str,
    params: dict[str, Any],
    *,
    token: str | None = None,
    timeout: float = ZABBIX_TIMEOUT_SECONDS,
) -> Any:
    """调用 Zabbix JSON-RPC API；兼容 Bearer Token 认证。"""
    url = f"{base_url.rstrip('/')}/api_jsonrpc.php"
    headers = {"Content-Type": "application/json-rpc"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    payload = {
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
        "id": 1,
    }
    try:
        response = httpx.post(url, json=payload, headers=headers, timeout=timeout)
    except httpx.HTTPError as exc:
        raise ConnectorError(f"请求 Zabbix 失败：{exc}") from exc
    if response.status_code >= 400:
        raise ConnectorError(f"Zabbix 返回 HTTP {response.status_code}")
    try:
        data = response.json()
    except ValueError as exc:
        raise ConnectorError("Zabbix 返回了无法解析的响应") from exc
    if isinstance(data, dict) and data.get("error"):
        error = data["error"]
        message = (
            error.get("data") or error.get("message")
            if isinstance(error, dict)
            else error
        )
        raise ConnectorError(f"Zabbix API 错误：{message}")
    return data.get("result", data) if isinstance(data, dict) else data


def zabbix_item_rows(
    base_url: str,
    item_key: str,
    *,
    token: str | None = None,
    timeout: float = ZABBIX_TIMEOUT_SECONDS,
) -> list[dict[str, Any]]:
    """读取匹配 item key 的最后一个值，返回 host/key/value。"""
    params: dict[str, Any] = {
        "output": ["itemid", "hostid", "key_", "name", "lastvalue", "units"],
        "selectHosts": ["host", "name"],
    }
    if "*" in item_key:
        params["search"] = {"key_": item_key}
        params["searchWildcardsEnabled"] = True
    else:
        params["filter"] = {"key_": [item_key]}
    result = zabbix_request(
        base_url, "item.get", params, token=token, timeout=timeout
    )
    if not isinstance(result, list):
        raise ConnectorError("Zabbix item.get 返回格式不正确")
    rows: list[dict[str, Any]] = []
    for item in result:
        raw = item.get("lastvalue")
        if raw in (None, ""):
            continue
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        hosts = item.get("hosts") or []
        host = ""
        if hosts:
            host = str(hosts[0].get("host") or hosts[0].get("name") or "")
        rows.append(
            {
                "host": host,
                "key": str(item.get("key_") or item_key),
                "value": value,
                "units": item.get("units"),
            }
        )
    return rows


_MOUNT_RE = re.compile(r"vfs\.fs\.size\[([^,\]]+)")


def _zabbix_dimensions(key: str, host: str) -> dict[str, Any]:
    dimensions: dict[str, Any] = {}
    if host:
        dimensions["instance"] = host
    match = _MOUNT_RE.search(key or "")
    if match:
        dimensions["mount"] = match.group(1)
    return dimensions


def _zabbix_samples(
    source: Any,
    *,
    token: str | None,
    servers: list[Any],
    workspace_id: str,
    current: datetime,
    result: dict[str, Any],
) -> list[dict[str, Any]]:
    samples: list[dict[str, Any]] = []
    for metric, item_key in _query_map(source, "zabbix").items():
        try:
            rows = zabbix_item_rows(source.base_url, item_key, token=token)
        except ConnectorError as exc:
            result["errors"].append({"metric": metric, "error": str(exc)})
            continue
        for row in rows:
            host = row["host"]
            server_id = resolve_server_id(
                host,
                instance_map=getattr(source, "instance_map", None),
                servers=servers,
            )
            if not server_id:
                result["errors"].append(
                    {
                        "metric": metric,
                        "instance": host,
                        "error": "未匹配到已配置服务器",
                    }
                )
                continue
            samples.append(
                {
                    "workspace_id": workspace_id,
                    "server_id": server_id,
                    "metric": metric,
                    "value": row["value"],
                    "unit": UNIT_BY_METRIC.get(metric),
                    "dimensions": _zabbix_dimensions(row["key"], host),
                    "observed_at": current,
                    "source": "zabbix",
                }
            )
    return samples


def normalise_host(value: str) -> str:
    """把 `10.0.0.5:9100`、`http://10.0.0.5` 之类统一成纯主机名。"""
    text = str(value or "").strip()
    if "://" in text:
        text = text.split("://", 1)[1]
    text = text.split("/", 1)[0]
    if "@" in text:
        text = text.rsplit("@", 1)[1]
    if text.count(":") == 1:
        text = text.split(":", 1)[0]
    return text.strip().lower()


def resolve_server_id(
    instance: str,
    *,
    instance_map: dict[str, Any] | None,
    servers: list[Any],
) -> str | None:
    mapping = instance_map or {}
    if instance and instance in mapping:
        return str(mapping[instance])
    host = normalise_host(instance)
    if host and host in mapping:
        return str(mapping[host])
    if not host:
        return None
    for server in servers:
        address = getattr(server, "address", "")
        if address and normalise_host(address) == host:
            return str(getattr(server, "alias", "") or "")
    return None


def _query_map(source: Any, kind: str = "prometheus") -> dict[str, str]:
    queries = getattr(source, "queries", None) or {}
    if not isinstance(queries, dict) or not queries:
        return dict(
            DEFAULT_ZABBIX_QUERIES if kind == "zabbix" else DEFAULT_QUERIES
        )
    return {str(key): str(value) for key, value in queries.items()}


def sync_source(
    repo: Any,
    settings: Any,
    source: Any,
    *,
    secret_box: Any,
    notifier: Any = None,
    settings_service: Any = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """同步单个数据源：查询 → 落样本 → 评估告警 → 通知。"""
    current = now or _now()
    workspace_id = str(getattr(source, "workspace_id", "") or "")
    result: dict[str, Any] = {
        "source_id": getattr(source, "id", ""),
        "workspace_id": workspace_id,
        "servers": [],
        "sample_count": 0,
        "transitions": 0,
        "notifications": 0,
        "errors": [],
    }
    if not workspace_id:
        result["errors"].append({"error": "数据源未绑定项目"})
        return result
    token = None
    if getattr(source, "token_ciphertext", None):
        token = secret_box.decrypt(source.token_ciphertext) if secret_box else None
    servers = repo.list_server_targets()
    kind = str(getattr(source, "kind", "prometheus") or "prometheus")
    samples: list[dict[str, Any]] = []
    if kind == "zabbix":
        samples = _zabbix_samples(
            source,
            token=token,
            servers=servers,
            workspace_id=workspace_id,
            current=current,
            result=result,
        )
    elif kind == "prometheus":
        for metric, promql in _query_map(source, kind).items():
            try:
                rows = prometheus_instant(source.base_url, promql, token=token)
            except ConnectorError as exc:
                result["errors"].append({"metric": metric, "error": str(exc)})
                continue
            for row in rows:
                server_id = resolve_server_id(
                    row["instance"],
                    instance_map=getattr(source, "instance_map", None),
                    servers=servers,
                )
                if not server_id:
                    result["errors"].append(
                        {
                            "metric": metric,
                            "instance": row["instance"],
                            "error": "未匹配到已配置服务器",
                        }
                    )
                    continue
                dimensions: dict[str, Any] = {}
                if row["instance"]:
                    dimensions["instance"] = row["instance"]
                for key in ("mountpoint", "device", "job"):
                    if row["labels"].get(key):
                        dimensions[key] = row["labels"][key]
                samples.append(
                    {
                        "workspace_id": workspace_id,
                        "server_id": server_id,
                        "metric": metric,
                        "value": row["value"],
                        "unit": UNIT_BY_METRIC.get(metric),
                        "dimensions": dimensions,
                        "observed_at": current,
                        "source": "prometheus",
                    }
                )
    else:
        result["errors"].append({"error": f"不支持的数据源类型：{kind}"})
    samples = [
        item
        for item in samples
        if item["metric"] != "disk.percent"
        or not is_noise_disk_mount(
            str(item["dimensions"].get("mount") or item["dimensions"].get("mountpoint") or ""),
            str(item["dimensions"].get("device") or ""),
        )
    ]
    if samples:
        try:
            repo.add_metric_samples(samples)
            result["sample_count"] = len(samples)
        except Exception as exc:  # noqa: BLE001 - 写库失败要如实上报
            result["errors"].append(
                {"error": f"存储指标失败：{type(exc).__name__}: {exc}"}
            )
            samples = []
    if samples:
        ensure_default_alert_rules(repo)
        rules = repo.list_alert_rules(enabled_only=True, workspace_id=workspace_id)
        rule_names = {rule.id: rule.name for rule in rules}
        for server_id in dict.fromkeys(item["server_id"] for item in samples):
            try:
                transitions = evaluate_alerts(
                    repo,
                    workspace_id=workspace_id,
                    server_id=server_id,
                    rules=rules,
                    now=current,
                )
            except Exception as exc:  # noqa: BLE001
                result["errors"].append(
                    {"server_id": server_id, "error": f"告警评估失败：{exc}"}
                )
                continue
            result["transitions"] += len(transitions)
            notified, notify_errors = _apply_transitions(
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
            result["notifications"] += notified
            result["errors"].extend(notify_errors)
            if server_id not in result["servers"]:
                result["servers"].append(server_id)
    status = "ok" if not result["errors"] else "error"
    mark = getattr(repo, "mark_monitor_source", None)
    if mark is not None:
        first_error = (
            str(result["errors"][0].get("error") or "")[:300]
            if result["errors"]
            else None
        )
        mark(source.id, status=status, error=first_error, checked_at=current)
    return result


def sync_all_sources(
    repo: Any,
    settings: Any,
    secret_box: Any,
    *,
    notifier: Any = None,
    settings_service: Any = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    results: list[dict[str, Any]] = []
    for source in repo.list_monitor_sources(enabled_only=True):
        try:
            results.append(
                sync_source(
                    repo,
                    settings,
                    source,
                    secret_box=secret_box,
                    notifier=notifier,
                    settings_service=settings_service,
                    now=now,
                )
            )
        except Exception as exc:  # noqa: BLE001 - 单个数据源失败不影响其他
            results.append(
                {
                    "source_id": getattr(source, "id", ""),
                    "errors": [{"error": f"同步失败：{type(exc).__name__}: {exc}"}],
                    "servers": [],
                    "sample_count": 0,
                    "transitions": 0,
                    "notifications": 0,
                }
            )
    return {
        "sources": len(results),
        "servers": sum(len(item["servers"]) for item in results),
        "sample_count": sum(item["sample_count"] for item in results),
        "transitions": sum(item["transitions"] for item in results),
        "notifications": sum(item["notifications"] for item in results),
        "errors": [error for item in results for error in item["errors"]],
        "results": results,
    }
