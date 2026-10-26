"""确定性 Wiki 投影：事实 → Markdown 页面，不调用模型。"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

CATEGORY_TITLES = {
    "identity": "身份与访问",
    "services": "服务与端口",
    "network": "网络与暴露面",
    "storage": "存储与容量",
    "runtime": "运行时与依赖",
    "security": "安全与合规",
    "monitoring": "监控与健康",
    "changes": "变更与事件",
}

CATEGORY_ORDER = tuple(CATEGORY_TITLES)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _cell(value: Any, limit: int = 80) -> str:
    text = str(value if value is not None else "—")
    text = text.replace("\n", " ").replace("|", "\\|")
    if len(text) > limit:
        text = text[: limit - 1] + "…"
    return text or "—"


def _table(headers: list[str], rows: list[list[Any]]) -> str:
    lines = [
        "| " + " | ".join(headers) + " |",
        "| " + " | ".join(["---"] * len(headers)) + " |",
    ]
    for row in rows:
        lines.append("| " + " | ".join(_cell(item) for item in row) + " |")
    return "\n".join(lines)


def _fact_map(facts: list[Any]) -> dict[str, Any]:
    return {fact.fact_key: fact.value for fact in facts}


def _latest(facts: list[Any]) -> datetime | None:
    values = [fact.observed_at for fact in facts if fact.observed_at is not None]
    return max(values) if values else None


def _stale_count(facts: list[Any], now: datetime) -> int:
    return sum(
        1
        for fact in facts
        if getattr(fact, "expires_at", None) is not None
        and fact.expires_at < now
    )


def _percent(value: Any) -> float:
    try:
        return float(str(value or "0").rstrip("%"))
    except ValueError:
        return 0.0


def _header(server_id: str, title: str, facts: list[Any]) -> str:
    latest = _latest(facts)
    observed = latest.isoformat() if latest else "尚未采集"
    stale = _stale_count(facts, _now())
    suffix = f"；其中 {stale} 项已过期" if stale else ""
    return (
        f"# {server_id} · {title}\n\n"
        f"> 最后采集：{observed}{suffix}\n"
        "> 本页由只读采集器确定性生成，不包含模型推断。\n"
    )


def _empty() -> str:
    return (
        "> 尚未采集。点击刷新后只读采集服务器实际情况；"
        "没有数据时不展示健康结论。\n"
    )


def render_server_page(server_id: str, category: str, facts: list[Any]) -> str:
    title = CATEGORY_TITLES.get(category, category)
    parts = [_header(server_id, title, facts)]
    if not facts:
        parts.append(_empty())
        return "\n".join(parts)
    values = _fact_map(facts)

    if category == "identity":
        rows = [
            ["操作系统", values.get("os.name")],
            ["系统版本", values.get("os.version")],
            ["内核", values.get("kernel")],
            ["架构", values.get("arch")],
            ["运行时长", values.get("uptime")],
        ]
        parts.append(_table(["字段", "值"], rows))
    elif category == "services":
        failed = values.get("failed") or []
        running = values.get("running") or []
        ports = values.get("ports") or []
        parts.append(
            f"**失败服务数：{len(failed)}**；运行中服务数：{len(running)}；监听端口数：{len(ports)}\n"
        )
        if failed:
            parts.append("### 失败服务\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in failed))
        if running:
            parts.append(
                "### 运行中服务（最多 50 条）\n\n"
                + "\n".join(f"- `{_cell(item, 200)}`" for item in running[:50])
            )
        if ports:
            parts.append(
                "### 监听端口\n\n"
                + _table(
                    ["协议", "状态", "地址", "端口"],
                    [
                        [item.get("proto"), item.get("state"), item.get("address"), item.get("port")]
                        for item in ports[:100]
                    ],
                )
            )
    elif category == "network":
        interfaces = values.get("interfaces") or []
        if interfaces:
            parts.append(
                "### 网卡\n\n"
                + _table(
                    ["接口", "地址"],
                    [[item.get("name"), item.get("addresses")] for item in interfaces],
                )
            )
        routes = values.get("routes") or []
        if routes:
            parts.append("### 路由\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in routes))
        dns = values.get("dns") or []
        if dns:
            parts.append("### DNS\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in dns))
        parts.append(
            "\n> 监听 0.0.0.0 不等于互联网可达；没有外部连通验证时不推断公网暴露。\n"
        )
    elif category == "storage":
        disks = values.get("disks") or []
        if disks:
            parts.append(
                "### 磁盘\n\n"
                + _table(
                    ["文件系统", "容量", "已用", "可用", "使用率", "挂载点"],
                    [
                        [
                            item.get("filesystem"),
                            item.get("size"),
                            item.get("used"),
                            item.get("available"),
                            item.get("use_percent"),
                            item.get("mount"),
                        ]
                        for item in disks
                    ],
                )
            )
            risky = [item for item in disks if _percent(item.get("use_percent")) >= 85]
            if risky:
                parts.append(
                    "### 容量风险\n\n"
                    + "\n".join(
                        f"- `{_cell(item.get('mount'), 120)}` 使用率 {item.get('use_percent')}"
                        for item in risky
                    )
                )
        inodes = values.get("inodes") or []
        if inodes:
            parts.append(
                "### inode\n\n"
                + _table(
                    ["文件系统", "总量", "已用", "可用", "使用率", "挂载点"],
                    [
                        [
                            item.get("filesystem"),
                            item.get("size"),
                            item.get("used"),
                            item.get("available"),
                            item.get("use_percent"),
                            item.get("mount"),
                        ]
                        for item in inodes
                    ],
                )
            )
        mounts = values.get("mounts") or []
        if mounts:
            parts.append(
                "### 挂载\n\n"
                + _table(
                    ["目标", "类型", "来源"],
                    [[item.get("target"), item.get("fstype"), item.get("source")] for item in mounts],
                )
            )
    elif category == "runtime":
        versions = values.get("versions") or {}
        if versions:
            parts.append(
                "### 运行时版本\n\n"
                + _table(["运行时", "版本"], [[key, value] for key, value in versions.items()])
            )
        timers = values.get("timers") or []
        if timers:
            parts.append("### 定时器\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in timers))
    elif category == "security":
        parts.append(f"**当前用户：** `{_cell(values.get('current_user'), 120)}`\n")
        sshd = values.get("sshd") or {}
        if sshd:
            parts.append(
                "### SSH 配置（只读指令）\n\n"
                + _table(["配置项", "值"], [[key, value] for key, value in sshd.items()])
            )
        users = values.get("login_users") or []
        if users:
            parts.append(
                "### 普通用户\n\n"
                + _table(
                    ["用户", "UID", "Shell"],
                    [[item.get("name"), item.get("uid"), item.get("shell")] for item in users],
                )
            )
        parts.append(f"**sudo 规则数：** {values.get('sudo_rule_count', 0)}")
        risks: list[str] = []
        if str(sshd.get("PermitRootLogin") or "").lower() in {"yes", "prohibit-password"}:
            risks.append("SSH 允许/部分允许 root 登录")
        if str(sshd.get("PasswordAuthentication") or "").lower() == "yes":
            risks.append("SSH 开启密码认证")
        if risks:
            parts.append("### 需要关注\n\n" + "\n".join(f"- {item}" for item in risks))
        parts.append(
            "\n> 这里只展示采集到的事实；没有规则检查结果时，不推断安全等级。\n"
        )
    elif category == "monitoring":
        parts.append(
            "> 监控模块尚未启用或尚未采集。\n"
            "> 没有指标/告警数据时不展示健康结论。\n"
        )
    elif category == "changes":
        uptime_since = values.get("uptime_since")
        if uptime_since:
            parts.append(f"**系统启动时间：** `{_cell(uptime_since, 120)}`\n")
        logins = values.get("recent_logins") or []
        if logins:
            parts.append("### 最近登录\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in logins))
        parts.append(
            "\n> 这里只记录已采集的系统时间和登录记录；文件/配置外部变更需依赖变更记录或后续采集差异。\n"
        )
    else:
        parts.append(_table(["字段", "值"], [[key, values[key]] for key in values]))
    return "\n".join(parts) + "\n"


def render_project_overview(workspace_name: str, servers: list[dict[str, Any]]) -> str:
    total = len(servers)
    scanned = sum(1 for item in servers if item.get("fact_count"))
    failed_services = sum(int(item.get("failed_service_count") or 0) for item in servers)
    disk_risks = sum(1 for item in servers if item.get("max_disk_percent", 0) >= 85)
    root_login = sum(1 for item in servers if item.get("root_login"))
    unknown = sum(1 for item in servers if not item.get("fact_count"))
    active_alerts = sum(int(item.get("alert_count") or 0) for item in servers)
    parts = [
        f"# {workspace_name} · 项目概览",
        "",
        f"> 绑定服务器 {total} 台；已采集 {scanned} 台；未采集 {unknown} 台。",
        "> 只展示已采集事实；未启用模块不显示健康结论。",
        "",
    ]
    if total == 0:
        parts.append(
            "> 项目尚未绑定服务器。请先在「资产与连接」中添加服务器成员。\n"
        )
        return "\n".join(parts)
    parts.append(
        _table(
            ["服务器", "角色/环境", "系统", "运行时长", "失败服务", "最高磁盘", "活动告警", "SSH root", "最后采集"],
            [
                [
                    item["server_id"],
                    item.get("role") or item.get("environment") or "—",
                    item.get("os") or "—",
                    item.get("uptime") or "—",
                    item.get("failed_service_count", 0),
                    item.get("max_disk_usage") or "—",
                    item.get("alert_count", 0),
                    "是" if item.get("root_login") else "否/未知",
                    item.get("last_observed") or "未采集",
                ]
                for item in servers
            ],
        )
    )
    parts.extend(
        [
            "",
            "### 汇总",
            "",
            f"- 失败服务总数：{failed_services}",
            f"- 磁盘使用率 ≥85% 的服务器数：{disk_risks}",
            f"- 活动告警总数：{active_alerts}",
            f"- SSH 允许/部分允许 root 登录的服务器数：{root_login}",
            f"- 未采集服务器数：{unknown}",
        ]
    )
    return "\n".join(parts) + "\n"


def refresh_server_wiki(repo: Any, workspace_id: str, server_id: str) -> list[Any]:
    facts = repo.list_facts(workspace_id, server_id)
    grouped: dict[str, list[Any]] = {}
    for fact in facts:
        grouped.setdefault(fact.category, []).append(fact)
    pages: list[Any] = []
    for category in CATEGORY_ORDER:
        category_facts = grouped.get(category, [])
        if category == "monitoring":
            from ops_agent.ops.monitoring import render_monitoring_page

            content, latest = render_monitoring_page(repo, workspace_id, server_id)
        else:
            content = render_server_page(server_id, category, category_facts)
            latest = _latest(category_facts)
        page, _ = repo.upsert_wiki_page(
            workspace_id=workspace_id,
            scope_type="server",
            scope_id=server_id,
            category=category,
            title=f"{server_id} · {CATEGORY_TITLES[category]}",
            content_md=content,
            content_json={
                "category": category,
                "server_id": server_id,
                "fact_count": len(category_facts),
                "stale_count": _stale_count(category_facts, _now()),
            },
            freshness_at=latest,
        )
        pages.append(page)
    return pages


def refresh_project_wiki(repo: Any, workspace_id: str, workspace_name: str = "项目") -> Any:
    resources = repo.list_project_resources(workspace_id)
    servers: list[dict[str, Any]] = []
    for resource in resources:
        facts = repo.list_facts(workspace_id, resource.resource_id)
        values: dict[str, Any] = {}
        for fact in facts:
            values[fact.fact_key] = fact.value
        disks = values.get("disks") or []
        max_disk = max((_percent(item.get("use_percent")) for item in disks), default=0.0)
        sshd = values.get("sshd") or {}
        servers.append(
            {
                "server_id": resource.resource_id,
                "role": resource.role,
                "environment": resource.environment,
                "os": values.get("os.name"),
                "uptime": values.get("uptime"),
                "failed_service_count": len(values.get("failed") or []),
                "max_disk_percent": max_disk,
                "max_disk_usage": max(
                    (item.get("use_percent") for item in disks if item.get("use_percent")),
                    key=_percent,
                    default=None,
                ),
                "root_login": str(sshd.get("PermitRootLogin") or "").lower()
                in {"yes", "prohibit-password"},
                "alert_count": repo.count_active_alerts(workspace_id, resource.resource_id),
                "last_observed": _latest(facts).isoformat() if _latest(facts) else None,
                "fact_count": len(facts),
            }
        )
    content = render_project_overview(workspace_name, servers)
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        category="overview",
        title=f"{workspace_name} · 项目概览",
        content_md=content,
        content_json={
            "server_count": len(servers),
            "scanned_count": sum(1 for item in servers if item["fact_count"]),
            "failed_service_total": sum(item["failed_service_count"] for item in servers),
            "disk_risk_count": sum(1 for item in servers if item["max_disk_percent"] >= 85),
        },
        freshness_at=_now(),
    )
    return page
